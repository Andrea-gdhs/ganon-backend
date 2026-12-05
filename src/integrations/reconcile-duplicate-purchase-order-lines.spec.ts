import {
  normItemCode,
  indexNetSuite9693ByOrderAndItem,
  runLineReconciliation,
} from '../../scripts/reconcile-duplicate-purchase-order-lines.mjs';

describe('reconcile-duplicate-purchase-order-lines', () => {
  it('normalizes prefixed item_name codes like CP : CP19BN', () => {
    expect(normItemCode('CP : CP19BN')).toBe('CP19BN');
    expect(normItemCode('P : P14B')).toBe('P14B');
    expect(normItemCode('EC5001')).toBe('EC5001');
  });

  it('reconciles duplicate SYN- lines using NetSuite 9693 evidence and preserves over-received quantity', async () => {
    const raw9693 = [
      {
        'ID Proveedor': '992',
        'ID interno': '16500001',
        'ID de línea': '1',
        'Orden de compra': 'OCGDH33788',
        Artículo: 'CP19BN',
        'Cantidad Ordenada': '100',
        'Cantidad Recibida': '104',
      },
    ];

    const client = {
      async query(sql) {
        const s = sql.trim().toUpperCase();
        if (s === 'BEGIN' || s === 'ROLLBACK' || s === 'COMMIT') return { rows: [] };
        if (s.includes('INFORMATION_SCHEMA.TABLE_CONSTRAINTS')) return { rows: [] };
        if (s.includes('FROM PURCHASE_ORDER_LINES POL')) {
          return {
            rows: [
              {
                id: 'line-a',
                purchase_order_id: 'po-33788',
                netsuite_line_id: 'SYN-1b3eef03-1',
                item_id: null,
                item_name: 'CP : CP19BN',
                quantity_ordered: '100.0000',
                quantity_received: '84.0000',
                po_number: 'OCGDH33788',
                vendor_id: '992',
              },
              {
                id: 'line-b',
                purchase_order_id: 'po-33788',
                netsuite_line_id: 'SYN-4c483bf',
                item_id: null,
                item_name: 'CP : CP19BN',
                quantity_ordered: '100.0000',
                quantity_received: '61.0000',
                po_number: 'OCGDH33788',
                vendor_id: '992',
              },
            ],
          };
        }
        return { rows: [], rowCount: 0 };
      },
    };

    const report = await runLineReconciliation({ client, apply: false, raw9693 });
    expect(report.totalCandidateGroups).toBe(1);
    expect(report.reconciledGroups).toBe(1);
    expect(report.conflictGroups).toBe(0);
    expect(report.linesDeleted).toBe(1);
    expect(report.reconciled[0].quantityReceived).toBe(104);
    expect(report.rolledBack).toBe(true);
  });

  it('blocks merging when NetSuite 9693 has multiple legitimate lines for the same item', async () => {
    const raw9693 = [
      { 'ID Proveedor': '992', 'Orden de compra': 'OCGDH34000', Artículo: 'EC5001', 'Cantidad Ordenada': '500', 'Cantidad Recibida': '500' },
      { 'ID Proveedor': '992', 'Orden de compra': 'OCGDH34000', Artículo: 'EC5001', 'Cantidad Ordenada': '500', 'Cantidad Recibida': '200' },
    ];
    expect(indexNetSuite9693ByOrderAndItem(raw9693).get('992::OCGDH34000::EC5001')).toHaveLength(2);

    const client = {
      async query(sql) {
        const s = sql.trim().toUpperCase();
        if (s === 'BEGIN' || s === 'ROLLBACK' || s === 'COMMIT') return { rows: [] };
        if (s.includes('INFORMATION_SCHEMA.TABLE_CONSTRAINTS')) return { rows: [] };
        if (s.includes('FROM PURCHASE_ORDER_LINES POL')) {
          return {
            rows: [
              { id: 'l1', purchase_order_id: 'po-1', netsuite_line_id: 'SYN-1', item_id: null, item_name: 'EC5001', quantity_ordered: '500', quantity_received: '500', po_number: 'OCGDH34000', vendor_id: '992' },
              { id: 'l2', purchase_order_id: 'po-1', netsuite_line_id: 'SYN-2', item_id: null, item_name: 'EC5001', quantity_ordered: '500', quantity_received: '200', po_number: 'OCGDH34000', vendor_id: '992' },
            ],
          };
        }
        return { rows: [] };
      },
    };

    const report = await runLineReconciliation({ client, apply: false, raw9693 });
    expect(report.reconciledGroups).toBe(0);
    expect(report.conflictGroups).toBe(1);
    expect(report.conflicts[0].reason).toBe('multiple_legitimate_netsuite_lines');
  });
});
