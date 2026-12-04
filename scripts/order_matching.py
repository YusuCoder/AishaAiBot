"""Matches an order, as Allegro knows it, to its invoice in Fakturownia.

Hard evidence decides first (no AI):
  * NIP on the invoice = the NIP the buyer gave Allegro                          → certain
  * Allegro e-mail on the invoice (BaseLinker copies it) + the amount paid        → certain
  * amount paid + a name (buyer, delivery person/company, invoice company) or postcode → certain
  * a full name + every product with its quantity                                → certain
Whatever is still unclear goes to the AI with the closest invoices, which answers match / none / unsure
with a reason. An AI match is never final: a person confirms it before a WZ is made.
"""
import datetime as dt
import json
import os
import re
import sys
import time
import urllib.error
import urllib.request

from check_invoices import INVOICE_MARGIN_DAYS, TZ, ToolError, norm_name, products_score

AI_CANDIDATES = 6
AI_MODEL = os.environ.get('INVOICE_AI_MODEL') or os.environ.get('OPENAI_MODEL') or 'gpt-5-mini'
# Matching needs more thought than translating, so this defaults higher than the bot's own setting.
AI_EFFORT = os.environ.get('INVOICE_AI_EFFORT') or 'medium'


def digits(value):
    return re.sub(r'\D', '', str(value or ''))


def tokens(value):
    return set(norm_name(value).split())


def money(value):
    try:
        return round(float(value), 2)
    except (TypeError, ValueError):
        return None


# ─── What we know about each side ───────────────────────────────────────────

def order_facts(order, file_client=None):
    """The facts of an Allegro checkout form that an invoice can be compared with."""
    buyer = order.get('buyer') or {}
    delivery = (order.get('delivery') or {}).get('address') or {}
    invoice = order.get('invoice') or {}
    inv_address = invoice.get('address') or {}
    company = inv_address.get('company') or {}
    person = inv_address.get('naturalPerson') or {}
    buyer_address = buyer.get('address') or {}

    names = []

    def add(label, value):
        value = ' '.join(str(value or '').split())
        if value and not any(value.lower() == n.lower() for _, n in names):
            names.append((label, value))

    add('buyer', f"{buyer.get('firstName') or ''} {buyer.get('lastName') or ''}")
    add('buyer company', buyer.get('companyName'))
    add('delivery person', f"{delivery.get('firstName') or ''} {delivery.get('lastName') or ''}")
    add('delivery company', delivery.get('companyName'))
    add('invoice company', company.get('name'))
    add('invoice person', f"{person.get('firstName') or ''} {person.get('lastName') or ''}")
    add('name in the file', file_client)

    bought = None
    stamps = [li.get('boughtAt') for li in order.get('lineItems') or [] if li.get('boughtAt')]
    if stamps:
        bought = dt.datetime.fromisoformat(min(stamps).replace('Z', '+00:00')).astimezone(TZ).date()

    addresses = []
    for label, a, street, zip_key in (('delivery', delivery, 'street', 'zipCode'),
                                      ('buyer', buyer_address, 'street', 'postCode'),
                                      ('invoice', inv_address, 'street', 'zipCode')):
        if a.get(zip_key) or a.get('city'):
            addresses.append({'label': label, 'street': a.get(street) or '', 'zip': digits(a.get(zip_key)),
                              'city': a.get('city') or '', 'country': a.get('countryCode') or ''})

    items = [{'name': (li.get('offer') or {}).get('name') or '', 'offerId': (li.get('offer') or {}).get('id'),
              'quantity': li.get('quantity'), 'price': money((li.get('price') or {}).get('amount'))}
             for li in order.get('lineItems') or []]
    return {
        'names': names,
        'nip': digits(company.get('taxId')),
        'email': str(buyer.get('email') or '').strip().lower(),
        'login': buyer.get('login') or '',
        'phone': digits(buyer.get('phoneNumber') or delivery.get('phoneNumber'))[-9:],
        'zips': {a['zip'] for a in addresses if a['zip']},
        'cities': {norm_name(a['city']) for a in addresses if a['city']},
        'addresses': addresses,
        'total': money(((order.get('summary') or {}).get('totalToPay') or {}).get('amount')),
        'currency': str(((order.get('summary') or {}).get('totalToPay') or {}).get('currency') or '').upper(),
        'delivery_cost': money(((order.get('delivery') or {}).get('cost') or {}).get('amount')),
        'items': items,
        'invoice_requested': bool(invoice.get('required')),
        'bought': bought,
        'status': order.get('status'),
    }


_buyer_cache = {}


def invoice_buyer_tokens(inv):
    key = inv.get('id') or id(inv)
    if key not in _buyer_cache:
        _buyer_cache[key] = (tokens(inv.get('buyer_name')) | tokens(inv.get('buyer_first_name')) | tokens(inv.get('buyer_last_name'))
                             | tokens(inv.get('buyer_person')) | tokens(inv.get('buyer_company')))
    return _buyer_cache[key]


def evidence(facts, inv, order_lines):
    """Everything that ties this order to this invoice."""
    found = {}
    if facts['nip'] and digits(inv.get('buyer_tax_no')) == facts['nip']:
        found['nip'] = True
    inv_email = str(inv.get('buyer_email') or '').strip().lower()
    if facts['email'] and inv_email == facts['email']:
        found['email'] = True
    gross = money(inv.get('price_gross'))
    inv_currency = str(inv.get('currency') or '').upper()
    same_currency = not facts.get('currency') or not inv_currency or facts['currency'] == inv_currency
    if same_currency and facts['total'] is not None and gross is not None and abs(gross - facts['total']) <= 0.01:
        found['amount'] = True
    buyer = invoice_buyer_tokens(inv)
    for label, name in facts['names']:
        t = tokens(name)
        if t and len(t) >= 2 and t <= buyer:
            found['name'] = label
            break
    if 'name' not in found:
        for label, name in facts['names']:
            words = name.replace('-', ' ').split()
            last = tokens(words[-1]) if words else set()
            if last and last & buyer and len(next(iter(last))) > 2:
                found['surname'] = label
                break
    if digits(inv.get('buyer_post_code')) and digits(inv.get('buyer_post_code')) in facts['zips']:
        found['postcode'] = True
    if facts['phone'] and facts['phone'] in (digits(inv.get('buyer_phone'))[-9:], digits(inv.get('buyer_mobile_phone'))[-9:]):
        found['phone'] = True
    # Comparing products is the slow part, and products alone never link an invoice to a person:
    # only compare them when something else already does (a month can be ~1,500 orders × ~1,000 invoices).
    if not found:
        return found
    score = products_score(order_lines, inv) if order_lines else 0
    if order_lines and score == len(order_lines):
        found['products'] = True
    elif score:
        found['some products'] = f"{score}/{len(order_lines)}"
    return found


def certain(found):
    """Hard evidence only: the reason the match is certain, or None."""
    if found.get('nip'):
        return 'NIP'
    if found.get('email') and found.get('amount'):
        return 'Allegro e-mail + amount paid'
    if found.get('amount') and found.get('name'):
        return f"amount paid + {found['name']} name"
    if found.get('amount') and found.get('postcode'):
        return 'amount paid + postcode'
    if found.get('name') and found.get('products'):
        return f"{found['name']} name + all products"
    if found.get('email') and found.get('products'):
        return 'Allegro e-mail + all products'
    return None


PERSONAL_LINKS = ('nip', 'email', 'name', 'surname', 'postcode', 'phone')


def personal_link(found):
    """Whether anything ties the invoice to this person (amount and products alone never do)."""
    return any(key in found for key in PERSONAL_LINKS)


def weight(found):
    w = {'nip': 50, 'email': 20, 'amount': 15, 'name': 12, 'products': 10, 'postcode': 8, 'phone': 8,
         'surname': 4, 'some products': 3}
    return sum(v for k, v in w.items() if k in found)


def describe(found):
    parts = []
    for key in ('nip', 'email', 'amount', 'name', 'surname', 'postcode', 'phone', 'products', 'some products'):
        if key not in found:
            continue
        value = found[key]
        label = {'nip': 'NIP', 'email': 'Allegro e-mail', 'amount': 'amount paid', 'postcode': 'postcode',
                 'phone': 'phone', 'products': 'all products'}.get(key)
        if key == 'name':
            label = f"{value} name"
        elif key == 'surname':
            label = f"{value} surname"
        elif key == 'some products':
            label = f"products {value}"
        parts.append(label)
    return ', '.join(parts)


def in_window(facts, inv, fallback_day):
    day = facts['bought'] or fallback_day
    if not day:
        return True
    issued = dt.date.fromisoformat(str(inv.get('issue_date') or inv.get('sell_date'))[:10])
    # A day before covers invoices dated by the payment, which can come just before midnight UTC.
    return day - dt.timedelta(days=1) <= issued <= day + dt.timedelta(days=INVOICE_MARGIN_DAYS)


# ─── AI for the unclear orders ──────────────────────────────────────────────

AI_SYSTEM = """You match Allegro orders to the VAT invoices a Polish home-textile shop issued for them in Fakturownia.
Invoices were created automatically by BaseLinker from the Allegro order, usually 0-3 days after payment, sometimes up to two weeks.

You get one order (from the Allegro API) and a few candidate invoices from the same days. Decide which invoice, if any, was issued for this order.

Think about the real situations:
- The invoice can be in the name of another household member (same surname or same address), of the delivery person, or of the buyer's company (the person's name is often inside the company name, e.g. "AW Jan Kowalski", "F.U.H. SAK Krystian Strzelczyk"), or the reverse.
- BaseLinker usually copies the buyer's Allegro e-mail (often @allegromail.pl) and phone to the invoice; the same e-mail or phone is strong evidence.
- The invoice total normally equals the amount paid, including delivery. A different total can mean a partial invoice, a discount, a cancelled item, or another order.
- Czech, Slovak and Hungarian buyers: diacritics and name order may differ.
- One invoice can cover two orders of the same buyer; one order can be split over two invoices.
- Product names on invoices are the offer titles, often cut short, sometimes with the SKU at the end; quantities should agree.
- The shop sells the same towels at the same prices to many people every day, so the same products and the same total prove NOTHING on their own. A match needs at least one link to this person: a name or surname, the same street/postcode/city, the same e-mail, phone or NIP. Without such a link answer "none" (or "unsure" if something is suggestive).
- Candidates marked "already matched" are almost certainly another order's invoice; pick one only if the evidence is overwhelming.
- If nothing fits well, answer "none". If two invoices fit equally, answer "unsure". Never guess.

Reply in English, reason in one or two short sentences naming the evidence."""

AI_SCHEMA = {
    'type': 'json_schema',
    'json_schema': {
        'name': 'invoice_match',
        'strict': True,
        'schema': {
            'type': 'object',
            'properties': {
                'verdict': {'type': 'string', 'enum': ['match', 'none', 'unsure']},
                'invoice_number': {'type': 'string', 'description': 'The matching invoice number, or "" when none/unsure'},
                'reason': {'type': 'string'},
            },
            'required': ['verdict', 'invoice_number', 'reason'],
            'additionalProperties': False,
        },
    },
}


def ai_enabled():
    return bool(os.environ.get('OPENAI_API_KEY'))


def invoice_for_ai(inv, found, taken_by):
    return {
        'number': inv.get('number'),
        'issue_date': inv.get('issue_date'),
        'buyer_name': inv.get('buyer_name'),
        'buyer_person': inv.get('buyer_person') or None,
        'buyer_tax_no': inv.get('buyer_tax_no') or None,
        'buyer_address': ' '.join(x for x in (inv.get('buyer_street'), inv.get('buyer_post_code'), inv.get('buyer_city'),
                                              inv.get('buyer_country')) if x) or None,
        'buyer_email': inv.get('buyer_email') or None,
        'buyer_phone': inv.get('buyer_phone') or inv.get('buyer_mobile_phone') or None,
        'total_gross': money(inv.get('price_gross')),
        'currency': inv.get('currency'),
        'lines': [{'name': str(p.get('name') or '')[:90], 'quantity': p.get('quantity'), 'gross': money(p.get('total_price_gross'))}
                  for p in inv.get('positions') or []],
        'evidence_found_by_code': describe(found) or 'none',
        'already_matched': taken_by or None,
    }


def order_for_ai(order_id, facts, order_lines):
    return {
        'allegro_order_id': order_id,
        'bought': facts['bought'].isoformat() if facts['bought'] else None,
        'status': facts['status'],
        'names': [{'role': label, 'name': name} for label, name in facts['names']],
        'buyer_login': facts['login'],
        'buyer_email': facts['email'] or None,
        'phone_last_digits': facts['phone'] or None,
        'buyer_nip': facts['nip'] or None,
        'invoice_requested_on_allegro': facts['invoice_requested'],
        'addresses': facts['addresses'],
        'amount_paid': facts['total'],
        'currency': facts.get('currency') or None,
        'delivery_cost': facts['delivery_cost'],
        'items': facts['items'],
        'warehouse_lines_in_file': [{'product': l.get('product'), 'quantity': l.get('qty')} for l in order_lines],
    }


def ask_ai(order_payload, candidates_payload):
    body = {
        'model': AI_MODEL,
        'messages': [
            {'role': 'system', 'content': AI_SYSTEM},
            {'role': 'user', 'content': json.dumps({'order': order_payload, 'candidate_invoices': candidates_payload},
                                                   ensure_ascii=False, default=str)},
        ],
        'response_format': AI_SCHEMA,
    }
    if AI_EFFORT and AI_MODEL.startswith(('gpt-5', 'o')):
        body['reasoning_effort'] = AI_EFFORT
    req = urllib.request.Request('https://api.openai.com/v1/chat/completions', data=json.dumps(body).encode(),
                                 headers={'Authorization': f"Bearer {os.environ['OPENAI_API_KEY']}",
                                          'Content-Type': 'application/json'})
    for attempt in range(4):
        try:
            with urllib.request.urlopen(req, timeout=120) as res:
                answer = json.load(res)
            content = answer['choices'][0]['message'].get('content') or '{}'
            return json.loads(content)
        except urllib.error.HTTPError as err:
            if err.code in (429, 500, 502, 503) and attempt < 3:
                time.sleep(5 * (attempt + 1))
                continue
            raise ToolError(f"AI check failed: HTTP {err.code}")
        except (urllib.error.URLError, TimeoutError, KeyError, json.JSONDecodeError) as err:
            if attempt < 3:
                time.sleep(5 * (attempt + 1))
                continue
            raise ToolError(f"AI check failed: {type(err).__name__}")


# ─── Suggesting a warehouse product for an unknown offer ────────────────────

SUGGEST_SYSTEM = """You help a Polish home-textile shop link an Allegro offer to the product in its warehouse (Fakturownia).
You get the offer title (and seller SKU if any) and a list of warehouse products (code + name). Pick the warehouse product
that this offer sells, and how many units of it one bought item takes.
- Match on product type (towel, bath towel, bathrobe, set), size (e.g. 70x140 = 70*140), weight (g/m2), model/line
  (Olimp, Diamante/Diamant, Jakard/żakard/jacquard, Dalmatian, Aisha, 3versia), and colour when the warehouse product has one.
- Jacquard towels of any design (Gracia, Donna, Diamante, Corona…) are stocked as the generic Jakard product of that size,
  regardless of colour; count them in towels (units 1 per towel bought), like the warehouse lists do.
- A "komplet/zestaw" offer is usually its own set product; use several products only if no set product fits.
- "examples" are offers this shop already linked to warehouse products. They show how the shop maps its offers
  (which product line, set or single product, units). Follow them: an offer like an example maps the same way, even
  when the title doesn't name the line.
- If nothing fits clearly, return an empty code. Never invent a code that is not in the list.
Reply in English; the reason is one short sentence."""

SUGGEST_SCHEMA = {
    'type': 'json_schema',
    'json_schema': {
        'name': 'warehouse_suggestion',
        'strict': True,
        'schema': {
            'type': 'object',
            'properties': {
                'code': {'type': 'string', 'description': 'A code from the list, or "" if none fits'},
                'units': {'type': 'number', 'description': 'Units of that product per bought item (usually 1)'},
                'confidence': {'type': 'string', 'enum': ['high', 'medium', 'low']},
                'reason': {'type': 'string'},
            },
            'required': ['code', 'units', 'confidence', 'reason'],
            'additionalProperties': False,
        },
    },
}

SIZE_IN_TITLE = re.compile(r'(\d{2,3})\s*(?:x|×|\*|na)\s*(\d{2,3})', re.I)
MAX_SUGGEST_CANDIDATES = 60


def suggestion_candidates(title, warehouse):
    """The warehouse products worth showing the AI: same size first, else the closest by words."""
    sizes = {(int(a), int(b)) for a, b in SIZE_IN_TITLE.findall(title or '')}
    picked = []
    for code, name in warehouse.items():
        text = f"{code} {name}".lower().replace('×', 'x').replace('*', 'x')
        if any(f"{a}x{b}" in text.replace(' ', '') or f"{a}{b}" in code for a, b in sizes):
            picked.append((code, name))
    if len(picked) < 3:
        words = tokens(title)
        scored = sorted(warehouse.items(), key=lambda kv: -len(words & tokens(f"{kv[0]} {kv[1]}")))
        picked += [kv for kv in scored if kv not in picked][:MAX_SUGGEST_CANDIDATES - len(picked)]
    return picked[:MAX_SUGGEST_CANDIDATES]


MAX_EXAMPLES = 15


def similar_examples(title, sku_map):
    """The dictionary entries whose titles share the most words with this one."""
    words = tokens(title)
    scored = []
    for entry in (sku_map or {}).values():
        label = entry.get('label') or ''
        overlap = len(words & tokens(label))
        if overlap >= 2 and entry.get('components'):
            scored.append((overlap, label, entry['components']))
    scored.sort(key=lambda s: -s[0])
    return [{'offer_title': label, 'warehouse_products': comps} for _, label, comps in scored[:MAX_EXAMPLES]]


def suggest_warehouse_product(title, sku, warehouse, sku_map=None):
    """The AI's best guess for an unknown offer, or None. Only codes that exist are ever returned."""
    examples = similar_examples(title, sku_map)
    candidates = suggestion_candidates(title, warehouse)
    # Codes the examples use are always offered, even if the size search missed them.
    for example in examples:
        for part in example['warehouse_products']:
            code = str(part.get('code') or '').upper()
            if code in warehouse and code not in dict(candidates):
                candidates.append((code, warehouse[code]))
    if not candidates:
        return None
    body = {
        'model': AI_MODEL,
        'messages': [
            {'role': 'system', 'content': SUGGEST_SYSTEM},
            {'role': 'user', 'content': json.dumps({'offer_title': title, 'seller_sku': sku, 'examples': examples,
                                                    'warehouse_products': [{'code': c, 'name': n} for c, n in candidates]},
                                                   ensure_ascii=False)},
        ],
        'response_format': SUGGEST_SCHEMA,
    }
    if AI_EFFORT and AI_MODEL.startswith(('gpt-5', 'o')):
        body['reasoning_effort'] = 'low'
    req = urllib.request.Request('https://api.openai.com/v1/chat/completions', data=json.dumps(body).encode(),
                                 headers={'Authorization': f"Bearer {os.environ['OPENAI_API_KEY']}", 'Content-Type': 'application/json'})
    answer = None
    for attempt in range(4):
        try:
            with urllib.request.urlopen(req, timeout=90) as res:
                answer = json.loads(json.load(res)['choices'][0]['message'].get('content') or '{}')
            break
        except urllib.error.HTTPError as err:
            if err.code in (429, 500, 502, 503) and attempt < 3:
                time.sleep(4 * (attempt + 1))
                continue
            print(f"[suggest] OpenAI HTTP {err.code}", file=sys.stderr)
            return None
        except Exception as err:  # a suggestion is a convenience: no suggestion beats a failed check
            if attempt < 3:
                time.sleep(4 * (attempt + 1))
                continue
            print(f"[suggest] {type(err).__name__}", file=sys.stderr)
            return None
    if answer is None:
        return None
    code = str(answer.get('code') or '').strip().upper()
    if code not in dict(candidates):
        return None
    units = answer.get('units')
    confidence = answer.get('confidence') or 'low'
    if not examples and confidence == 'high':
        # Without the shop's own examples a guess is never more than "medium".
        confidence = 'medium'
    return {'code': code, 'units': float(units) if isinstance(units, (int, float)) and units > 0 else 1.0,
            'confidence': confidence, 'reason': str(answer.get('reason') or '').strip(), 'name': warehouse.get(code),
            'examples': len(examples)}
