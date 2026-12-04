#!/usr/bin/env python3
"""Runs one "Invoice check & WZ" job for the bot (src/invoiceTools.js).

    python3 scripts/tool_job.py <job.json>

job.json: {"kind": "check" | "wz_plan" | "wz_create", "input": <xlsx path>, "output": <xlsx path>,
           "params": {...}}
  order_ids:  input = the uploaded order list → rows = the order ids in it (the bot reads them from Allegro)
  check:      input = the uploaded order list, "allegro" = JSON file {order id: checkout form},
              "skuMap" = JSON file {key: {components}} (the SKU dictionary); the result also has "learned",
              params = {"ai": true} (period read from the orders; "from"/"to" only as a fallback)
  sku_import: input = an Excel with SKU (or offer) and warehouse code columns → rows = dictionary entries
  wz_plan:    input = the check's result Excel, params = {"approved": [invoice numbers checked by hand]}
  wz_create:  same, plus params.limit (0 = all)

Prints one JSON object per line: {"event": "progress", "stage", "done", "total"}, then either
{"event": "result", "summary", "rows"} or {"event": "error", "message"}. Nothing else goes to stdout.
"""
import json, os, sys, time, traceback

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import check_invoices  # noqa: E402

_last = [0.0]


def emit(event):
    sys.stdout.write(json.dumps(event, ensure_ascii=False, default=str) + '\n')
    sys.stdout.flush()


def on_progress(stage, done, total):
    # Every message with a new stage, otherwise at most twice a second.
    now = time.time()
    if total and done not in (total, 1) and now - _last[0] < 0.5:
        return
    _last[0] = now
    emit({'event': 'progress', 'stage': stage, 'done': done, 'total': total})


def main():
    with open(sys.argv[1]) as f:
        job = json.load(f)
    check_invoices.PROGRESS = on_progress
    kind, params = job['kind'], job.get('params') or {}

    if kind == 'check':
        # No period means: read it from the orders in the file.
        allegro = {}
        if job.get('allegro'):
            with open(job['allegro']) as f:
                allegro = json.load(f)
        sku_map = {}
        if job.get('skuMap'):
            with open(job['skuMap']) as f:
                sku_map = json.load(f)
        unknown = {}
        # Fakturownia's products: a selling SKU that is already a product code needs no dictionary entry,
        # and unknown offers get a suggestion from them. Only needed when some lines come from Allegro.
        warehouse = None
        if allegro and str(job['input']).lower().endswith('.txt'):
            check_invoices.progress('Reading Fakturownia products')
            warehouse = check_invoices.load_warehouse_products()
        lines, results, order_ids, period = check_invoices.run_check(
            job['input'], params.get('from'), params.get('to'), allegro=allegro, use_ai=params.get('ai', True),
            sku_map=sku_map, unknown=unknown, warehouse=warehouse)
        if unknown and warehouse:
            import order_matching
            if order_matching.ai_enabled():
                items = list(unknown.values())[:40]
                for index, item in enumerate(items, 1):
                    check_invoices.progress('AI is suggesting warehouse products', index, len(items))
                    item['suggestion'] = order_matching.suggest_warehouse_product(item.get('label') or '', item.get('sku'), warehouse, sku_map)
        check_invoices.write_report(job['output'], period[0], period[1], lines, results, order_ids)
        summary = check_invoices.check_summary(results, order_ids, lines, period)
        summary['fromDictionary'] = sum(1 for l in lines if l.get('source') == 'dictionary')
        summary['unknownSkus'] = list(unknown.values())
        if warehouse and unknown:
            summary['warehouseProducts'] = [{'code': code, 'name': name} for code, name in sorted(warehouse.items())]
        emit({'event': 'result', 'summary': summary, 'rows': check_invoices.check_rows(lines, results),
              'learned': check_invoices.learn_pairs(lines, allegro)})
    elif kind in ('wz_plan', 'wz_create'):
        import create_wz
        apply = kind == 'wz_create'
        results = create_wz.run_wz(job['input'], apply=apply, limit=int(params.get('limit') or 0),
                                   approved=params.get('approved') or [])
        create_wz.write_report(job['output'], apply, results)
        emit({'event': 'result', 'summary': create_wz.wz_summary(results), 'rows': results})
    elif kind == 'sku_import':
        entries, skipped = check_invoices.read_sku_list(job['input'])
        emit({'event': 'result', 'summary': {'entries': len(entries), 'skipped': skipped}, 'rows': entries})
    elif kind == 'order_ids':
        # Step one of a check: which orders the bot should read from Allegro.
        sheet, lines = check_invoices.read_orders(job['input'])
        emit({'event': 'result', 'summary': {}, 'rows': list(dict.fromkeys(l['order'] for l in lines))})
    else:
        raise check_invoices.ToolError(f"Unknown job kind {kind!r}")


if __name__ == '__main__':
    try:
        main()
    except check_invoices.ToolError as err:
        emit({'event': 'error', 'message': str(err)})
        sys.exit(1)
    except Exception as err:  # noqa: BLE001
        # The trace goes to the bot's log (stderr), not to the CRM.
        traceback.print_exc()
        emit({'event': 'error', 'message': f"Unexpected error: {type(err).__name__}"})
        sys.exit(1)
