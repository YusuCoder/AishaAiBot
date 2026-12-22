#!/usr/bin/env python3
"""Creates the missing WZ (goods issue) documents in the main Fakturownia, one per invoice.

Input is the Excel made by check_invoices.py. Each invoice found there gets a WZ that:
  * is dated the invoice's issue date and numbered in its own monthly series, WZ/01/2026/1, WZ/01/2026/2 …
    (the automatic WZ numbering for new orders is left alone),
  * has the invoice's seller department, issuer, buyer and warehouse,
  * lists the real warehouse products from the spisanie file (column "Product" in the check Excel) with their
    quantities, valued at purchase price (latest PZ price, else the product's purchase price),
  * is linked to the invoice, as Fakturownia does itself, so the invoice shows its WZ.
Invoices that already have a WZ are skipped, so running it again never makes doubles.

Dry run by default: only writes an Excel of what it would create.

    python3 scripts/create_wz.py <invoice_check.xlsx>                  # dry run
    python3 scripts/create_wz.py <invoice_check.xlsx> --apply --limit 3 # create the first 3
    python3 scripts/create_wz.py <invoice_check.xlsx> --apply           # create all
    --include-check   also invoices marked "Check by hand" (only after you have checked them)
"""
import argparse, collections, datetime as dt, json, os, re, sys, time
import urllib.parse, urllib.request

import openpyxl
from openpyxl.styles import Font, PatternFill
from openpyxl.utils import get_column_letter

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import check_invoices  # noqa: E402
from check_invoices import (ENV, FAKTUROWNIA, SHARE_SOURCE, TOWELS_PER_SET, ToolError, http_json,  # noqa: E402
                            not_whole_towels, progress, require_env)

TOKEN = ENV.get('MAIN_FAKTUROWNIA_TOKEN') or ''
# Sets sold one towel at a time: the WZ takes off the sold share of a set (1 towel of a 2-set = 0.5).
# The spisanie file counts towels; the warehouse product is the whole set (TOWELS_PER_SET in check_invoices).
# Lines that are a delivery, not goods leaving the warehouse.
DELIVERY = re.compile(r'^(shipment|allegro\b|wysy[łl]k|dostaw|kurier|paczk|przesy[łl]k|inpost|dpd|dhl|gls|ups|orlen|poczta|fedex)', re.I)


def get(path, **params):
    query = urllib.parse.urlencode({**params, 'api_token': TOKEN})
    time.sleep(0.25)
    return http_json(urllib.request.Request(f"{FAKTUROWNIA}/{path}?{query}"), f"Fakturownia GET {path.split('?')[0]}")


def send(method, path, body):
    data = json.dumps({**body, 'api_token': TOKEN}).encode()
    req = urllib.request.Request(f"{FAKTUROWNIA}/{path}", data=data, method=method,
                                 headers={'Content-Type': 'application/json', 'Accept': 'application/json'})
    time.sleep(0.25)
    try:
        with urllib.request.urlopen(req, timeout=60) as res:
            return json.load(res)
    except urllib.error.HTTPError as err:
        # Only the field errors, never the raw body: Fakturownia can echo the api_token.
        try:
            detail = json.load(err)
            detail = {k: v for k, v in detail.items() if k in ('message', 'code', 'errors')} if isinstance(detail, dict) else {}
        except Exception:
            detail = {}
        raise ToolError(f"{method} {path.split('.json')[0]}: HTTP {err.code} {json.dumps(detail, ensure_ascii=False)[:300]}")


def read_check(path, include_check, approved=()):
    """Invoices to make WZ for: every "Invoice found", plus "Check by hand" ones that were approved."""
    approved = {str(n).strip() for n in approved}
    try:
        ws = openpyxl.load_workbook(path, data_only=True).active
    except Exception:
        raise ToolError('The check result could not be opened as an Excel workbook.')
    rows = list(ws.iter_rows(values_only=True))
    head_at = next((i for i, r in enumerate(rows) if r and r[0] == 'Status'), None)
    if head_at is None:
        raise ToolError('This is not an invoice check result (no "Status" header).')
    header = list(rows[head_at])
    col = {name: header.index(name) for name in ('Status', 'Invoice number', 'Allegro order id', 'Client', 'Product', 'Qty')}
    source_col = header.index('Product source') if 'Product source' in header else None
    invoices = collections.OrderedDict()
    for r in rows[head_at + 1:]:
        if not r or not r[col['Invoice number']]:
            continue
        number = str(r[col['Invoice number']]).strip()
        status = r[col['Status']]
        # "AI match" is like "Check by hand": only after a person confirmed it.
        if not (status == 'Invoice found' or (status in ('Check by hand', 'AI match') and (include_check or number in approved))):
            continue
        entry = invoices.setdefault(number, {'orders': set(), 'client': r[col['Client']], 'goods': collections.OrderedDict(),
                                             'no_codes': False, 'shares': set()})
        entry['orders'].add(r[col['Allegro order id']])
        if source_col is not None and str(r[source_col] or '').startswith('Allegro'):
            # A line the SKU dictionary didn't know: its product is an Allegro offer title, not a warehouse code.
            entry['no_codes'] = True
            continue
        code = str(r[col['Product']] or '').strip().upper()
        if code:
            entry['goods'][code] = entry['goods'].get(code, 0) + float(r[col['Qty']] or 0)
            # Towel sets are counted in towels. A line that gives the share of a set instead (0.25) would be
            # divided a second time: checked line by line, because 0.25 + 0.75 adds up to a whole number.
            marked = source_col is not None and str(r[source_col] or '') == SHARE_SOURCE
            if code in TOWELS_PER_SET and (marked or not_whole_towels(code, r[col['Qty']])):
                entry['shares'].add(code)
    return invoices


def load_products():
    """Warehouse products by code (the codes in the spisanie file)."""
    by_code, page = {}, 1
    while True:
        batch = get('products.json', page=page, per_page=100)
        for p in batch:
            if p.get('code'):
                by_code.setdefault(p['code'].strip().upper(), p)
        if len(batch) < 100:
            return by_code
        page += 1


_purchase = {}
def purchase_price(product):
    """Net purchase price: the latest non-zero PZ price of the product, else its own purchase price."""
    pid = product['id']
    if pid not in _purchase:
        actions = get('warehouse_actions.json', product_id=pid, kind='pz', per_page=100)
        priced = [a for a in actions if a.get('kind') == 'pz' and float(a.get('purchase_price_net') or 0) > 0]
        priced.sort(key=lambda a: a.get('created_at') or '')
        if priced:
            _purchase[pid] = (float(priced[-1]['purchase_price_net']), 'PZ')
        elif float(product.get('purchase_price_net') or 0) > 0:
            _purchase[pid] = (float(product['purchase_price_net']), 'product')
        else:
            _purchase[pid] = (0.0, None)
    return _purchase[pid]


def find_invoice(number):
    found = [i for i in get('invoices.json', number=number) if i.get('number') == number]
    return get(f"invoices/{found[0]['id']}.json") if found else None


def series_state(month_prefix, start, end):
    """Numbers already used in this month's series, and which invoices those WZ cover."""
    used, covered, page = set(), set(), 1
    while True:
        docs = get('warehouse_documents.json', page=page, per_page=100, period='more',
                   date_from=start.isoformat(), date_to=end.isoformat())
        for d in docs:
            number = str(d.get('number') or '')
            if d.get('kind') == 'wz' and number.startswith(month_prefix):
                tail = number[len(month_prefix):]
                if tail.isdigit():
                    used.add(int(tail))
                covered.update(re.findall(r'faktur[ay]?\s+(\S+)', str(d.get('description') or ''), re.I))
        if len(docs) < 100:
            return used, covered
        page += 1


def plan_for(goods, products):
    """WZ lines from the spisanie file's warehouse codes and quantities."""
    actions, problems = [], []
    for code, qty in goods.items():
        product = products.get(code)
        if not product:
            problems.append(f"{code} is not a product in Fakturownia")
            continue
        if qty <= 0:
            problems.append(f"quantity {qty:g} for {code}")
            continue
        towels = TOWELS_PER_SET.get(code)
        if towels:
            qty = round(qty / towels, 4)
        price, source = purchase_price(product)
        if not source:
            problems.append(f"{code} has no purchase price (no PZ)")
        tax = product.get('tax') or 23
        label = f"{code} · {product.get('name', '')[:50]}" + (f" ({qty * towels:g} towels, {towels} per set)" if towels else '')
        actions.append({'product_id': str(product['id']), 'quantity': qty, 'purchase_price_net': price,
                        'purchase_tax': tax, 'tax': tax, 'name': label,
                        'price_note': f"{price:.2f} zł ({source or 'none'})"})
    return actions, problems


def run_wz(check_file, apply=False, limit=0, include_check=False, approved=()):
    """Plans (apply=False) or creates the WZ for the invoices in a check result. Returns one row per invoice."""
    require_env()
    wanted = read_check(check_file, include_check, approved)
    progress(f"{len(wanted)} invoices; {'creating WZ' if apply else 'preview only'}")

    progress('Reading Fakturownia products')
    products = load_products()
    # Read every invoice first, so each month's WZ are numbered in date order.
    loaded = []
    for idx, (number, info) in enumerate(wanted.items(), 1):
        progress('Reading invoices', idx, len(wanted))
        loaded.append((number, info, find_invoice(number)))
    seq = lambda n: [int(x) if x.isdigit() else 0 for x in re.findall(r'\d+', n)][:1]
    loaded.sort(key=lambda item: ((item[2] or {}).get('issue_date') or '9999', seq(item[0]), item[0]))

    series = {}  # month prefix → [used numbers, covered invoices]
    results, created = [], 0
    for idx, (number, info, inv) in enumerate(loaded, 1):
        progress('Creating WZ' if apply else 'Planning WZ', idx, len(loaded))
        row = {'invoice': number, 'client': info['client'], 'orders': ', '.join(sorted(info['orders'])),
               'date': '', 'buyer': '', 'wz': '', 'lines': '', 'goods': [], 'status': '', 'note': '',
               'wzId': None, 'url': None}
        results.append(row)
        if not inv:
            row.update(status='ERROR', note='invoice not found in Fakturownia')
            continue
        issue = dt.date.fromisoformat(inv['issue_date'])
        row.update(date=inv['issue_date'], buyer=inv.get('buyer_name') or '')
        if inv.get('kind') != 'vat':
            row.update(status='SKIPPED', note=f"invoice kind {inv.get('kind')}")
            continue
        if inv.get('warehouse_document_id'):
            row.update(status='SKIPPED', note=f"already has a WZ (id {inv['warehouse_document_id']})")
            continue

        prefix = f"WZ/{issue:%m}/{issue:%Y}/"
        if prefix not in series:
            month_start = issue.replace(day=1)
            month_end = (month_start + dt.timedelta(days=32)).replace(day=1) - dt.timedelta(days=1)
            series[prefix] = list(series_state(prefix, month_start, month_end))
        used, covered = series[prefix]
        if number in covered:
            row.update(status='SKIPPED', note='a WZ in this series already names this invoice')
            continue

        if info.get('no_codes'):
            row.update(status='NEEDS A LOOK', note='an order line has no warehouse product yet: assign its SKU in the '
                                                  'SKU dictionary (or check with the spisanie file), then check again')
            continue
        if info.get('shares'):
            codes = ', '.join(sorted(info['shares']))
            row.update(status='NEEDS A LOOK', note=f"{codes} is given as a share of a set (like 0.25), not in towels: "
                                                  'set its units in the SKU dictionary (or its quantity in the file) to '
                                                  'the number of towels, 1 for one towel, then check again')
            continue
        actions, problems = plan_for(info['goods'], products)
        row['lines'] = '\n'.join(f"{a['quantity']:g} × {a['name']} · buy {a['price_note']} = {a['quantity'] * a['purchase_price_net']:.2f} zł" for a in actions)
        row['goods'] = [{'quantity': a['quantity'], 'name': a['name'], 'price': a['purchase_price_net']} for a in actions]
        if problems or not actions:
            row.update(status='NEEDS A LOOK', note='; '.join(problems) or 'no goods on the invoice')
            continue

        next_no = max(used, default=0) + 1
        wz_number = f"{prefix}{next_no}"
        row['wz'] = wz_number
        if not apply or (limit and created >= limit):
            row['status'] = 'WOULD CREATE'
            used.add(next_no)
            continue

        body = {'warehouse_document': {
            'kind': 'wz',
            'number': wz_number,
            'warehouse_id': str(inv.get('warehouse_id') or ''),
            'issue_date': inv['issue_date'],
            'transaction_date': inv['issue_date'],
            'department_id': str(inv['department_id']) if inv.get('department_id') else None,
            'client_id': str(inv['client_id']) if inv.get('client_id') else None,
            'client_name': None if inv.get('client_id') else inv.get('buyer_name'),
            'seller_person': inv.get('seller_person'),
            'description': f"Do faktury {number}",
            'warehouse_actions': [{k: a[k] for k in ('product_id', 'quantity', 'purchase_price_net', 'purchase_tax', 'tax')}
                                  for a in actions],
        }}
        body['warehouse_document'] = {k: v for k, v in body['warehouse_document'].items() if v not in (None, '')}
        try:
            doc = send('POST', 'warehouse_documents.json', body)
            used.add(next_no)
            covered.add(number)
            send('PUT', f"warehouse_documents/{doc['id']}.json", {'warehouse_document': {'invoice_ids': [inv['id']]}})
            check = get(f"invoices/{inv['id']}.json")
            linked = str(check.get('warehouse_document_id')) == str(doc['id'])
            row.update(wz=doc.get('number') or wz_number, status='CREATED' if linked else 'CREATED, NOT LINKED',
                       wzId=doc['id'], url=f"{FAKTUROWNIA}/warehouse_documents/{doc['id']}")
            created += 1
        except ToolError as err:
            row.update(status='ERROR', note=str(err))
    return results


def wz_summary(results):
    counts = collections.Counter(r['status'] for r in results)
    return {'invoices': len(results), 'created': counts['CREATED'], 'notLinked': counts['CREATED, NOT LINKED'],
            'wouldCreate': counts['WOULD CREATE'], 'skipped': counts['SKIPPED'], 'needsLook': counts['NEEDS A LOOK'],
            'errors': counts['ERROR']}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('check_file')
    ap.add_argument('--apply', action='store_true', help='really create the WZ (default: dry run)')
    ap.add_argument('--limit', type=int, default=0, help='create at most this many WZ')
    ap.add_argument('--include-check', action='store_true')
    ap.add_argument('--out')
    args = ap.parse_args()
    try:
        results = run_wz(args.check_file, args.apply, args.limit, args.include_check)
    except ToolError as err:
        sys.exit(str(err))
    print()
    stamp = dt.datetime.now().strftime('%Y-%m-%d_%H%M')
    out = args.out or os.path.join(os.path.dirname(os.path.abspath(args.check_file)),
                                   f"wz_{'created' if args.apply else 'plan'}_{stamp}.xlsx")
    write_report(out, args.apply, results)
    print(' · '.join(f"{k}: {v}" for k, v in sorted(collections.Counter(r['status'] for r in results).items())))
    print(f"Saved: {out}")




def write_report(out, applied, results):
    wb = openpyxl.Workbook()
    ws = wb.active
    ws.title = 'WZ'
    counts = collections.Counter(r['status'] for r in results)
    ws.append([f"WZ {'created' if applied else 'plan (dry run, nothing created)'} — {dt.date.today()}"])
    ws['A1'].font = Font(bold=True, size=14)
    ws.append([f"{k}: {v}" for k, v in sorted(counts.items())])
    ws.append([])
    header = ['Status', 'WZ number', 'WZ / invoice date', 'Invoice number', 'Invoice buyer', 'Client in file',
              'Goods on the WZ', 'Allegro order ids', 'Note']
    ws.append(header)
    for cell in ws[4]:
        cell.font = Font(bold=True)
    fills = {'CREATED': 'C6EFCE', 'WOULD CREATE': 'DDEBF7', 'SKIPPED': 'EDEDED',
             'NEEDS A LOOK': 'FFEB9C', 'CREATED, NOT LINKED': 'FFEB9C', 'ERROR': 'FFC7CE'}
    for r in results:
        ws.append([r['status'], r['wz'], r['date'], r['invoice'], r['buyer'], r['client'], r['lines'], r['orders'], r['note']])
        ws.cell(ws.max_row, 1).fill = PatternFill('solid', fgColor=fills.get(r['status'], 'FFFFFF'))
    for i, w in enumerate([20, 18, 14, 14, 36, 24, 70, 40, 50], 1):
        ws.column_dimensions[get_column_letter(i)].width = w
    ws.freeze_panes = 'A5'
    wb.save(out)


if __name__ == '__main__':
    main()
