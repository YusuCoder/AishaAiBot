#!/usr/bin/env python3
"""Checks that every order in an Excel list has an invoice in the main Fakturownia.

Read-only: it only reads Fakturownia, never creates or changes anything.

    python3 scripts/check_invoices.py <orders.xlsx> [--from 2026-01-01 --to 2026-01-31] [--out result.xlsx]

The period is read from the orders (Allegro order IDs carry their date); --from/--to only for IDs without one.

BaseLinker no longer returns orders older than a few months, so each order is matched on its own data:
  * the buyer's name is in the invoice buyer (also inside a company name, "AW Jan Kowalski"),
  * the invoice is dated from the order day (read from the Allegro order id) to 14 days later,
  * the invoice lines have the order's sizes and quantities.
Name + all products = OK. Anything weaker is CHECK, with the reason; nothing = NO INVOICE.
"""
import argparse, collections, datetime as dt, json, os, re, sys, time, unicodedata, uuid
import urllib.parse, urllib.request

import openpyxl
from openpyxl.styles import Alignment, Font, PatternFill
from openpyxl.utils import get_column_letter

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
TZ = dt.timezone(dt.timedelta(hours=1))
# Orders paid at the end of a month are often invoiced a few days later.
INVOICE_MARGIN_DAYS = 14


class ToolError(Exception):
    """A problem worth showing to the person running the tool (never contains the token)."""


def load_env():
    env = {}
    path = os.path.join(ROOT, '.env')
    if os.path.exists(path):
        with open(path) as f:
            for line in f:
                if '=' in line and not line.lstrip().startswith('#'):
                    key, value = line.strip().split('=', 1)
                    env[key] = value.strip().strip('"').strip("'")
    for key in ('MAIN_FAKTUROWNIA_URL', 'MAIN_FAKTUROWNIA_TOKEN'):
        if os.environ.get(key):
            env[key] = os.environ[key]
    return env


ENV = load_env()
FAKTUROWNIA = (ENV.get('MAIN_FAKTUROWNIA_URL') or '').rstrip('/')

# Jacquard towels: the warehouse product is a whole set, but spisanie files and the SKU dictionary count them
# in towels. Only the WZ turns towels into the share of a set (1 towel of a 4-set = 0.25).
TOWELS_PER_SET = {'TWL-70140-JAKARD': 2, 'TWL-100150-JAKARD': 2, 'TWL-5090-JAKARD': 4}
# How a check result names a dictionary line that gives the share of a set where towels are expected.
SHARE_SOURCE = 'SKU dictionary (share of a set, not towels)'


def not_whole_towels(code, qty):
    """True when a quantity of a towel set can't be a number of towels: it is a share of a set (like 0.25),
    which the WZ would divide a second time."""
    if str(code or '').strip().upper() not in TOWELS_PER_SET:
        return False
    try:
        qty = float(qty or 0)
    except (TypeError, ValueError):
        return False
    return abs(qty - round(qty)) > 1e-6


def require_env():
    missing = [k for k in ('MAIN_FAKTUROWNIA_URL', 'MAIN_FAKTUROWNIA_TOKEN') if not ENV.get(k)]
    if missing:
        raise ToolError(f"Missing in .env: {', '.join(missing)}")


def http_json(req, what):
    for attempt in range(5):
        try:
            with urllib.request.urlopen(req, timeout=60) as res:
                return json.load(res)
        except urllib.error.HTTPError as err:
            # Never print the body: Fakturownia echoes the api_token in some errors.
            if err.code in (429, 500, 502, 503, 504) and attempt < 4:
                time.sleep(5 * (attempt + 1))
                continue
            raise ToolError(f"{what} failed: HTTP {err.code}")
        except (urllib.error.URLError, OSError) as err:  # OSError covers socket timeouts on every Python
            if attempt < 4:
                time.sleep(5 * (attempt + 1))
                continue
            raise ToolError(f"{what} failed: {type(err).__name__}")


# Where progress goes: the terminal by default, the CRM when the bot runs the tool.
PROGRESS = None


def progress(stage, done=None, total=None):
    if PROGRESS:
        PROGRESS(stage, done, total)
    else:
        text = f"{stage} {done}/{total}" if total else (f"{stage}: {done}" if done is not None else stage)
        print(f"\r{text:<70}", end='', flush=True)


def fakturownia_invoices(start, end):
    invoices, page = [], 1
    while True:
        query = urllib.parse.urlencode({'period': 'more', 'date_from': start.date().isoformat(),
                                        'date_to': end.date().isoformat(), 'per_page': 100, 'page': page, 'include_positions': 'true',
                                        'api_token': ENV['MAIN_FAKTUROWNIA_TOKEN']})
        batch = http_json(urllib.request.Request(f"{FAKTUROWNIA}/invoices.json?{query}"), 'Fakturownia invoices')
        invoices.extend(batch)
        progress('Reading Fakturownia invoices', len(invoices))
        if len(batch) < 100:
            break
        page += 1
        time.sleep(0.3)
    if not PROGRESS:
        print()
    return invoices


def norm_name(value):
    text = unicodedata.normalize('NFKD', str(value or '')).encode('ascii', 'ignore').decode().lower()
    return ' '.join(sorted(re.findall(r'[a-z]+', text)))


def norm_number(value):
    return re.sub(r'\s', '', str(value or '')).upper()


# Column names we recognise: the spisanie file (Russian), our own check result (English), Polish.
COLUMNS = {
    'order': ('id заказа', 'номера заказов', 'allegro order id', 'order id', 'id zamówienia', 'numer zamówienia'),
    'client': ('клиент', 'client', 'klient'),
    'login': ('логин', 'login'),
    'product': ('товар', 'product', 'produkt', 'sku'),
    'type': ('тип', 'type', 'typ'),
    'size': ('размер', 'size', 'rozmiar'),
    'color': ('цвет', 'colour', 'color', 'kolor'),
    'qty': ('количеств', 'всего списать', 'qty', 'quantity', 'ilość', 'ilosc'),
    'offer': ('оферт', 'allegro offer', 'offer', 'oferta'),
}
HEADER_SEARCH_ROWS = 15


def find_columns(header):
    """Column index per field; invoice columns of a check result are never taken for order data."""
    cells = [str(h or '').strip().lower() for h in header]

    def col(names):
        for exact in (True, False):
            for i, h in enumerate(cells):
                if not h or 'invoice' in h or 'faktur' in h:
                    continue
                if any((h == n) if exact else (n in h) for n in names):
                    return i
        return None

    return {field: col(names) for field, names in COLUMNS.items()}


UUID_RE = re.compile(r'[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}', re.I)


def read_order_ids_text(path):
    """Order IDs pasted as text (one per line, comma separated, or inside Allegro links)."""
    with open(path, encoding='utf-8', errors='ignore') as f:
        ids = list(dict.fromkeys(m.lower() for m in UUID_RE.findall(f.read())))
    if not ids:
        raise ToolError('No Allegro order IDs found in the pasted text.')
    empty = {'client': None, 'login': None, 'product': None, 'type': None, 'size': None, 'color': None, 'qty': None, 'offer': None}
    return 'pasted order IDs', [empty | {'order': i} for i in ids]


def read_orders(path):
    if str(path).lower().endswith('.txt'):
        return read_order_ids_text(path)
    try:
        wb = openpyxl.load_workbook(path, data_only=True)
    except Exception:
        raise ToolError('The file could not be opened as an Excel workbook (.xlsx).')
    # The spisanie file keeps one row per order line on its «По заказам» sheet; try that first.
    sheets = sorted(wb.worksheets, key=lambda s: 'заказ' not in s.title.lower())
    for ws in sheets:
        rows = list(ws.iter_rows(values_only=True))
        for head_at, header in enumerate(rows[:HEADER_SEARCH_ROWS]):
            if not header:
                continue
            c = find_columns(header)
            if c['order'] is None or c['client'] is None:
                continue
            lines = []
            for row in rows[head_at + 1:]:
                if not row or len(row) <= c['order'] or not row[c['order']]:
                    continue
                get = lambda k: row[c[k]] if c[k] is not None and c[k] < len(row) else None
                lines.append({k: get(k) for k in c} | {'order': str(row[c['order']]).strip()})
            if lines:
                return ws.title, lines
    raise ToolError('No order list found: the file needs columns for the client and the order ID '
                    '(like «Клиент» and «ID заказа», or "Client" and "Allegro order id").')


def order_date(order_id):
    """Allegro order ids are time-based UUIDs: the order's creation moment is inside."""
    try:
        u = uuid.UUID(order_id)
        if u.version != 1:
            return None
        return (dt.datetime(1582, 10, 15, tzinfo=dt.timezone.utc) + dt.timedelta(microseconds=u.time // 10)).astimezone(TZ).date()
    except ValueError:
        return None


def size_of(line):
    """'100x150' from the size column, else from a towel code like TWL-100150-… (sets have no size)."""
    size = str(line.get('size') or '').lower().replace(' ', '').replace('×', 'x')
    if re.fullmatch(r'\d+x\d+', size):
        return size
    code = str(line.get('product') or '')
    m = re.match(r'TWL-(?:SET-\d+-)?(\d{4,6})-', code)
    if m:
        digits = m.group(1)
        for cut in (2, 3):
            x, y = digits[:cut], digits[cut:]
            if len(y) in (2, 3) and int(x) < int(y):
                return f"{int(x)}x{int(y)}"
    return None


SIZE_RE = re.compile(r'(\d{2,3})\s*(?:x|×|\s)\s*(\d{2,3})(?!\d)')


def position_list(invoice):
    out = []
    for p in invoice.get('positions') or []:
        name = str(p.get('name') or '')
        low = name.lower()
        if low.startswith('shipment') or 'wysyłk' in low or 'dostaw' in low:
            continue
        try:
            qty = float(p.get('quantity') or 0)
        except ValueError:
            qty = 0
        sizes = {f"{int(a)}x{int(b)}" for a, b in SIZE_RE.findall(low) if int(a) < int(b)}
        out.append({'name': name.upper().replace(' ', ''), 'low': low, 'sizes': sizes, 'qty': qty})
    return out


def line_matches(line, pos):
    code = str(line.get('product') or '').upper().replace(' ', '')
    # Codes on invoices are often cut short at the end, so compare the first 10 characters.
    if code and len(code) >= 8 and code[:10] in pos['name']:
        return True
    if code.startswith('SET') or 'SET-' in code:
        return 'zestaw' in pos['low'] or 'komplet' in pos['low']
    size = size_of(line)
    return bool(size and size in pos['sizes'])


def products_score(order_lines, invoice):
    """How many order lines appear on the invoice with the same quantity (split lines are summed)."""
    positions = position_list(invoice)
    used, hits = set(), 0
    for line in order_lines:
        want = float(line.get('qty') or 0)
        got, taken = 0.0, []
        for i, pos in enumerate(positions):
            if i in used or not line_matches(line, pos) or got + pos['qty'] > want:
                continue
            got += pos['qty']
            taken.append(i)
            if got == want:
                break
        if want and got == want:
            used.update(taken)
            hits += 1
    return hits


def tokens(value):
    return set(norm_name(value).split())


def order_period(order_ids):
    """The first and last order day, read from the Allegro order ids (None if none carry a date)."""
    days = [d for d in (order_date(o) for o in order_ids) if d]
    return (min(days).isoformat(), max(days).isoformat()) if days else None


def load_warehouse_products():
    """Product code → name of every product in the main Fakturownia that has a code."""
    products, page = {}, 1
    while True:
        query = urllib.parse.urlencode({'page': page, 'per_page': 100, 'api_token': ENV['MAIN_FAKTUROWNIA_TOKEN']})
        batch = http_json(urllib.request.Request(f"{FAKTUROWNIA}/products.json?{query}"), 'Fakturownia products')
        for p in batch:
            code = str(p.get('code') or '').strip().upper()
            if code:
                products.setdefault(code, p.get('name') or '')
        if len(batch) < 100:
            return products
        page += 1
        time.sleep(0.3)


def sku_key(item):
    """The dictionary key of an Allegro order line: its selling SKU, else its offer id."""
    offer = item.get('offer') or {}
    sku = str((offer.get('external') or {}).get('id') or '').strip().upper()
    return f"sku:{sku}" if sku else (f"offer:{offer.get('id')}" if offer.get('id') else None)


def with_allegro_items(lines, allegro, sku_map=None, unknown=None, warehouse=None):
    """Pasted IDs have no client or products: take them from Allegro, with warehouse codes from the SKU
    dictionary. Lines the dictionary doesn't know are marked (no warehouse code) and listed in `unknown`."""
    sku_map = sku_map or {}
    out = []
    for line in lines:
        order = allegro.get(line['order'])
        if line.get('product') or not order:
            out.append(line | {'source': line.get('source') or 'file'})
            continue
        buyer = order.get('buyer') or {}
        client = ' '.join(x for x in (buyer.get('firstName'), buyer.get('lastName')) if x) or buyer.get('companyName')
        base = {'client': line.get('client') or client, 'login': line.get('login') or buyer.get('login')}
        for item in order.get('lineItems') or [{}]:
            offer = item.get('offer') or {}
            key = sku_key(item)
            known = sku_map.get(key) if key else None
            if not known and key and key.startswith('sku:') and warehouse and key[4:] in warehouse:
                # The selling SKU is itself a warehouse product code: nothing to translate.
                known = {'components': [{'code': key[4:], 'units': 1}]}
            if known:
                for part in known.get('components') or []:
                    out.append(line | base | {'product': str(part.get('code') or '').upper(), 'offer': offer.get('id'),
                                              'qty': round(float(item.get('quantity') or 0) * float(part.get('units') or 1), 4),
                                              'type': offer.get('name'), 'source': 'dictionary',
                                              # Marked here, where the units are known: 4 bought × 0.25 looks whole later.
                                              'share': not_whole_towels(part.get('code'), part.get('units') or 1)})
                continue
            out.append(line | base | {'product': offer.get('name'), 'qty': item.get('quantity'), 'offer': offer.get('id'),
                                      'source': 'allegro'})
            if unknown is not None and key:
                unknown.setdefault(key, {'key': key, 'label': offer.get('name'), 'offerId': offer.get('id'),
                                         'sku': key[4:] if key.startswith('sku:') else None, 'orders': 0})
                unknown[key]['orders'] += 1
    return out


def learn_pairs(lines, allegro):
    """Pairs of (Allegro order line → warehouse products) that a spisanie file shows, for the SKU dictionary.

    A file row names the offer and the warehouse code; Allegro gives that offer's SKU and how many were bought,
    so units = file quantity / bought quantity. A key the file contradicts itself about is left out."""
    learned, clash = {}, set()
    by_order = collections.defaultdict(list)
    for line in lines:
        if line.get('source', 'file') == 'file' and line.get('product') and allegro.get(line['order']):
            by_order[line['order']].append(line)
    for order_id, rows in by_order.items():
        items = allegro[order_id].get('lineItems') or []
        by_offer = {str((i.get('offer') or {}).get('id')): i for i in items}
        groups = collections.defaultdict(list)
        for row in rows:
            offers = re.findall(r'\d{8,}', str(row.get('offer') or ''))
            if len(offers) == 1 and offers[0] in by_offer:
                groups[offers[0]].append(row)
            elif not offers and len(items) == 1:
                groups[str((items[0].get('offer') or {}).get('id'))].append(row)
        for offer_id, group in groups.items():
            item = by_offer.get(offer_id) or (items[0] if len(items) == 1 else None)
            key = sku_key(item) if item else None
            bought = float(item.get('quantity') or 0) if item else 0
            if not key or bought <= 0:
                continue
            parts = collections.OrderedDict()
            for row in group:
                code = str(row['product']).strip().upper()
                parts[code] = parts.get(code, 0) + float(row.get('qty') or 0)
            components = [{'code': code, 'units': round(qty / bought, 4)} for code, qty in parts.items() if qty > 0]
            # A file that gives towel sets as shares of a set must not teach the dictionary those shares.
            if not components or any(not_whole_towels(part['code'], part['units']) for part in components):
                continue
            entry = {'key': key, 'label': (item.get('offer') or {}).get('name'), 'components': components, 'offerId': offer_id}
            if key in learned and learned[key]['components'] != components:
                clash.add(key)
            learned.setdefault(key, entry)
    return [entry for key, entry in learned.items() if key not in clash]


def read_sku_list(path):
    """An uploaded SKU list: a column with the selling SKU (or Allegro offer number) and one with the warehouse
    code; optional units. Several rows for the same SKU make a set."""
    try:
        wb = openpyxl.load_workbook(path, data_only=True)
    except Exception:
        raise ToolError('The file could not be opened as an Excel workbook (.xlsx).')
    names = {
        'sku': ('sku', 'selling sku', 'allegro sku', 'artykuł', 'символ', 'артикул', 'kod allegro', 'sygnatura'),
        'offer': ('offer', 'oferta', 'оферт', 'allegro offer', 'offer id', 'numer oferty'),
        'code': ('warehouse code', 'warehouse', 'kod magazynowy', 'magazyn', 'складской', 'товар для списания', 'code', 'kod'),
        'units': ('units', 'quantity', 'qty', 'ilość', 'ilosc', 'количество', 'шт'),
        'label': ('name', 'nazwa', 'название', 'title', 'tytuł'),
    }
    for ws in wb.worksheets:
        rows = list(ws.iter_rows(values_only=True))
        for head_at, header in enumerate(rows[:HEADER_SEARCH_ROWS]):
            cells = [str(h or '').strip().lower() for h in header or ()]
            col = {}
            for field, options in names.items():
                for exact in (True, False):
                    hit = next((i for i, h in enumerate(cells) if h and i not in col.values()
                                and any((h == o) if exact else (o in h) for o in options)), None)
                    if hit is not None:
                        col[field] = hit
                        break
            if 'code' not in col or not ({'sku', 'offer'} & set(col)):
                continue
            entries = collections.OrderedDict()
            skipped = 0
            for row in rows[head_at + 1:]:
                cell = lambda f: (row[col[f]] if f in col and col[f] < len(row) else None)
                code = str(cell('code') or '').strip().upper()
                sku = str(cell('sku') or '').strip().upper()
                offer = (re.findall(r'\d{8,}', str(cell('offer') or '')) or [None])[0]
                key = f"sku:{sku}" if sku else (f"offer:{offer}" if offer else None)
                if not key or not code:
                    skipped += 1 if any(row or ()) else 0
                    continue
                try:
                    units = float(str(cell('units') or 1).replace(',', '.'))
                except ValueError:
                    units = 1.0
                if not_whole_towels(code, units):
                    # Towel sets are counted in towels; a share of a set (0.25) would be divided again by the WZ.
                    skipped += 1
                    continue
                entry = entries.setdefault(key, {'key': key, 'label': str(cell('label') or '') or None, 'components': []})
                entry['components'].append({'code': code, 'units': units if units > 0 else 1.0})
            if entries:
                return list(entries.values()), skipped
    raise ToolError('No SKU list found: the file needs a column with the SKU (or Allegro offer number) and one with '
                    'the warehouse code, e.g. "SKU" and "Warehouse code".')


def run_check(path, start_day=None, end_day=None, allegro=None, use_ai=False, sku_map=None, unknown=None, warehouse=None):
    """Matches every order in the list to an invoice. Returns (lines, results, order_ids, period).

    The period is taken from the orders themselves (first to last order day); start_day/end_day are only a
    fallback for order IDs that carry no date. `allegro` maps order id → the Allegro checkout form (read by
    the bot); those orders are matched on hard evidence and, if use_ai, the unclear ones by the AI."""
    import order_matching as om
    allegro = allegro or {}
    lines = None
    require_env()
    sheet, lines = read_orders(path)
    if not lines:
        raise ToolError(f"No orders found in sheet {sheet!r}.")
    order_ids = list(dict.fromkeys(l['order'] for l in lines))
    lines = with_allegro_items(lines, allegro, sku_map, unknown, warehouse)
    # The orders' own dates win: a period typed by hand is only used when the IDs carry no date.
    found = order_period(order_ids)
    if found:
        start_day, end_day = found
    elif not start_day or not end_day:
        raise ToolError('The order dates could not be read from the order IDs. Set the period by hand.')
    start = dt.datetime.fromisoformat(start_day).replace(tzinfo=TZ)
    end = dt.datetime.fromisoformat(end_day).replace(hour=23, minute=59, second=59, tzinfo=TZ)
    if end < start:
        raise ToolError('The period ends before it starts.')
    progress(f"{len(lines)} lines, {len(order_ids)} orders from sheet {sheet!r}, {start_day} – {end_day}")

    fk = fakturownia_invoices(start, end + dt.timedelta(days=INVOICE_MARGIN_DAYS))
    fk = [i for i in fk if i.get('kind') != 'correction']

    results = {}
    allegro_orders = {}  # order id → (facts, order lines, candidates, placed)
    unclear = []   # (order_id, facts, order_lines, candidates) for the AI
    taken = {}     # invoice number → the order it was matched to with certainty
    for index, order_id in enumerate(order_ids, 1):
        progress('Matching orders', index, len(order_ids))
        order_lines = [l for l in lines if l['order'] == order_id]
        client = order_lines[0]['client']
        if allegro.get(order_id):
            # Decided after the loop, together with every other Allegro order (one invoice, one order).
            placed = order_date(order_id)
            facts = om.order_facts(allegro[order_id], client)
            candidates = []
            for inv in fk:
                if om.in_window(facts, inv, placed):
                    found = om.evidence(facts, inv, order_lines)
                    if found:
                        days = (dt.date.fromisoformat(inv['issue_date']) - (facts['bought'] or placed)).days if (facts['bought'] or placed) else 0
                        candidates.append((om.weight(found), days, inv, found))
            candidates.sort(key=lambda c: (-c[0], abs(c[1])))
            allegro_orders[order_id] = (facts, order_lines, candidates, placed)
            continue
        name = tokens(client)
        last_word = str(client or '').split()[-1] if str(client or '').strip() else ''
        surnames = tokens(last_word.replace('-', ' '))
        placed = order_date(order_id)

        def in_window(inv):
            if not placed:
                return True
            issued = dt.date.fromisoformat(str(inv.get('issue_date') or inv.get('sell_date'))[:10])
            return placed <= issued <= placed + dt.timedelta(days=INVOICE_MARGIN_DAYS)

        def buyer(inv):
            return tokens(inv.get('buyer_name')) | tokens(inv.get('buyer_first_name')) | tokens(inv.get('buyer_last_name')) | tokens(inv.get('buyer_person'))

        full = [i for i in fk if name and name <= buyer(i) and in_window(i)]
        family = [i for i in fk if surnames and surnames & buyer(i) and in_window(i) and i not in full]
        candidates = [(i, 'name') for i in full] + [(i, 'surname') for i in family]

        best = None
        for inv, how in candidates:
            score = products_score(order_lines, inv)
            key = (score, how == 'name', -abs((dt.date.fromisoformat(inv['issue_date']) - placed).days) if placed else 0)
            if best is None or key > best[0]:
                best = (key, inv, how, score)

        if best is None:
            results[order_id] = {'status': 'NO INVOICE', 'invoice': None, 'how': '', 'placed': placed,
                                 'score': 0, 'total': len(order_lines)}
            continue
        _, inv, how, score = best
        total = len(order_lines)
        if how == 'surname' and score == 0:
            results[order_id] = {'status': 'NO INVOICE', 'invoice': None, 'placed': placed, 'score': 0, 'total': total,
                                 'how': f"closest: {inv.get('number')} to {inv.get('buyer_name')}, products don't match"}
            continue
        status = 'OK' if how == 'name' and score == total else 'CHECK'
        why = {'name': 'buyer name', 'surname': 'same surname only'}[how]
        results[order_id] = {'status': status, 'invoice': inv, 'how': f"{why}; products {score}/{total}",
                             'placed': placed, 'score': score, 'total': total}

    # One invoice, one order: certain pairs are handed out strongest first (closest date on a tie), so two
    # identical orders of the same buyer get their own invoices instead of sharing one.
    pairs = sorted(((w, abs(days), oid, inv, found) for oid, (_, _, cands, _) in allegro_orders.items()
                    for w, days, inv, found in cands if om.certain(found)), key=lambda p: (-p[0], p[1]))
    assigned = {}
    for w, days, oid, inv, found in pairs:
        if oid in assigned or inv.get('number') in taken:
            continue
        assigned[oid] = (inv, found)
        taken[inv.get('number')] = oid
    for oid, (facts, order_lines, cands, placed) in allegro_orders.items():
        base = {'placed': facts['bought'] or placed, 'score': 0, 'total': len(order_lines), 'source': 'allegro'}
        cancelled = facts['status'] == 'CANCELLED'
        if oid in assigned:
            inv, found = assigned[oid]
            how = f"{om.certain(found)} · {om.describe(found)}"
            if cancelled:
                results[oid] = base | {'status': 'CHECK', 'invoice': inv, 'how': f"cancelled on Allegro but invoiced, may need a correction · {how}"}
            else:
                results[oid] = base | {'status': 'OK', 'invoice': inv, 'how': how}
            continue
        if cancelled:
            results[oid] = base | {'status': 'CANCELLED', 'invoice': None, 'how': 'cancelled on Allegro, no invoice needed'}
            continue
        free = [c for c in cands if c[2].get('number') not in taken]
        if free:
            _, _, inv, found = free[0]
            results[oid] = base | {'status': 'CHECK', 'invoice': inv, 'how': f"partly: {om.describe(found)}"}
        elif cands:
            _, _, inv, found = cands[0]
            results[oid] = base | {'status': 'CHECK', 'invoice': None,
                                   'how': f"the only fitting invoice {inv.get('number')} belongs to another order ({om.describe(found)})"}
        else:
            results[oid] = base | {'status': 'NO INVOICE', 'invoice': None,
                                   'how': 'no invoice in the window shares a name, address, e-mail or amount'}
            continue
        unclear.append((oid, facts, order_lines, [(w, inv, found) for w, _, inv, found in cands[:om.AI_CANDIDATES]]))
    results = {oid: results[oid] for oid in order_ids}

    for order_id, r in results.items():
        if allegro and r.get('source') != 'allegro':
            r['how'] = f"not found on Allegro, matched by the name in the file · {r['how']}".rstrip(' ·')

    if use_ai and unclear:
        if not om.ai_enabled():
            for order_id, *_ in unclear:
                results[order_id]['how'] += ' · AI not set up'
        else:
            failures = 0
            for index, (order_id, facts, order_lines, candidates) in enumerate(unclear, 1):
                progress('AI is checking unclear orders', index, len(unclear))
                r = results[order_id]
                if failures >= 3:
                    r['how'] += ' · AI unavailable'
                    continue
                payload = [om.invoice_for_ai(inv, found, taken.get(inv.get('number')) if taken.get(inv.get('number')) != order_id else None)
                           for _, inv, found in candidates]
                try:
                    answer = om.ask_ai(om.order_for_ai(order_id, facts, order_lines), payload)
                    failures = 0
                except ToolError as err:
                    failures += 1
                    r['how'] += f" · {err}"
                    continue
                reason = str(answer.get('reason') or '').strip()
                picked = next(((inv, found) for _, inv, found in candidates
                               if inv.get('number') == str(answer.get('invoice_number') or '').strip()), None)
                chosen = picked[0] if picked else None
                if answer.get('verdict') == 'match' and chosen and not om.personal_link(picked[1]):
                    # Same products and amount alone are common: never accept that as a match.
                    r.update(status='CHECK', invoice=chosen,
                             how=f"AI suggests {chosen.get('number')}, but nothing links it to this person (only {om.describe(picked[1])}) · AI: {reason}")
                elif answer.get('verdict') == 'match' and chosen:
                    owner = taken.get(chosen.get('number'))
                    note = f" (also matched to order {owner[:8]}…)" if owner and owner != order_id else ''
                    r.update(status='AI', invoice=chosen, how=f"AI: {reason}{note}")
                elif answer.get('verdict') == 'none':
                    r.update(status='NO INVOICE', invoice=None, how=f"AI: {reason}")
                else:
                    r.update(how=f"AI unsure: {reason} ({r['how']})")

    return lines, results, order_ids, (start_day, end_day)


def check_rows(lines, results):
    """One row per product line, as the CRM shows it."""
    rows = []
    for line in lines:
        r = results[line['order']]
        inv = r['invoice'] or {}
        rows.append({
            'status': r['status'], 'orderDate': r['placed'].isoformat() if r['placed'] else None,
            'orderId': line['order'], 'client': text(line['client']), 'login': text(line['login']),
            'product': text(line['product']), 'type': text(line['type']), 'size': text(line['size']),
            'color': text(line['color']), 'qty': number(line['qty']), 'offer': text(line['offer']),
            'invoiceNumber': inv.get('number'), 'invoiceDate': inv.get('issue_date'),
            'invoiceBuyer': inv.get('buyer_name'), 'invoiceGross': number(inv.get('price_gross')),
            'invoiceCurrency': inv.get('currency') or None,
            'how': r['how'] or None, 'productSource': line.get('source') or 'file',
        })
    return rows


def check_summary(results, order_ids, lines, period=None):
    counts = collections.Counter(results[o]['status'] for o in order_ids)
    summary = {'orders': len(order_ids), 'lines': len(lines), 'found': counts['OK'], 'ai': counts['AI'],
               'check': counts['CHECK'], 'missing': counts['NO INVOICE'], 'cancelled': counts['CANCELLED'],
               'fromAllegro': sum(1 for o in order_ids if results[o].get('source') == 'allegro')}
    if period:
        summary['from'], summary['to'] = period
    return summary


def text(value):
    return None if value is None or value == '' else str(value)


def number(value):
    try:
        return None if value in (None, '') else float(value)
    except (TypeError, ValueError):
        return None


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('file')
    ap.add_argument('--from', dest='start', help='first order day (default: read from the order IDs)')
    ap.add_argument('--to', dest='end', help='last order day (default: read from the order IDs)')
    ap.add_argument('--out')
    args = ap.parse_args()
    try:
        lines, results, order_ids, (start_day, end_day) = run_check(args.file, args.start, args.end)
    except ToolError as err:
        sys.exit(str(err))
    out = args.out or os.path.join(os.path.dirname(os.path.abspath(args.file)), f"invoice_check_{start_day}_{end_day}.xlsx")
    write_report(out, start_day, end_day, lines, results, order_ids)
    s = check_summary(results, order_ids, lines)
    print(f"\nOrders: {s['orders']} · invoice found {s['found']} · check by hand {s['check']} · no invoice {s['missing']}")
    print(f"Saved: {out}")




def write_report(out, start_day, end_day, lines, results, order_ids):
    wb = openpyxl.Workbook()
    ws = wb.active
    ws.title = 'Check'
    fills = {'OK': 'C6EFCE', 'AI': 'E4DFEC', 'CHECK': 'FFEB9C', 'NO INVOICE': 'FFC7CE', 'CANCELLED': 'EDEDED'}
    labels = {'OK': 'Invoice found', 'AI': 'AI match', 'CHECK': 'Check by hand', 'NO INVOICE': 'No invoice',
              'CANCELLED': 'Cancelled on Allegro'}

    counts = collections.Counter(results[o]['status'] for o in order_ids)
    ws.append([f"Invoice check {start_day} – {end_day} (main Fakturownia)"])
    ws['A1'].font = Font(bold=True, size=14)
    ws.append([f"Orders: {len(order_ids)}", f"Invoice found: {counts['OK']}", f"AI match: {counts['AI']}",
               f"Check by hand: {counts['CHECK']}", f"No invoice: {counts['NO INVOICE']}",
               f"Cancelled on Allegro: {counts['CANCELLED']}"])
    ws.append([])
    header = ['Status', 'Order date', 'Allegro order id', 'Client', 'Login', 'Product', 'Type', 'Size', 'Colour',
              'Qty', 'Allegro offer', 'Invoice number', 'Invoice date', 'Invoice buyer', 'Invoice gross', 'Currency', 'Matched by',
              'Product source']
    ws.append(header)
    for cell in ws[4]:
        cell.font = Font(bold=True)

    for line in lines:
        r = results[line['order']]
        inv = r['invoice'] or {}
        ws.append([
            labels[r['status']], r['placed'].isoformat() if r['placed'] else '', line['order'], line['client'],
            line['login'], line['product'], line['type'], line['size'], line['color'], line['qty'], line['offer'],
            inv.get('number', ''), inv.get('issue_date', ''), inv.get('buyer_name', ''),
            float(inv['price_gross']) if inv.get('price_gross') else '', inv.get('currency', ''), r['how'],
            SHARE_SOURCE if line.get('share') else
            {'allegro': 'Allegro (no warehouse code)', 'dictionary': 'SKU dictionary'}.get(line.get('source'), 'file'),
        ])
        ws.cell(ws.max_row, 1).fill = PatternFill('solid', fgColor=fills[r['status']])

    widths = [16, 11, 38, 26, 18, 28, 14, 10, 10, 6, 14, 14, 12, 40, 12, 9, 30, 22]
    for i, w in enumerate(widths, 1):
        ws.column_dimensions[get_column_letter(i)].width = w
    ws.freeze_panes = 'A5'
    ws.auto_filter.ref = f"A4:{get_column_letter(len(header))}{ws.max_row}"
    for row in ws.iter_rows(min_row=5):
        for cell in row:
            cell.alignment = Alignment(vertical='top')
    wb.save(out)


if __name__ == '__main__':
    main()
