import fs from 'node:fs';
import path from 'node:path';
import {
  TARGET_WRONG_ORDERS,
  validateNetSuiteIdentity,
  runReconciliation,
} from '../../scripts/reconcile-wrong-supplier-orders.mjs';

describe('reconcile-wrong-supplier-orders', () => {
  const sample9693 = [
    { 'Orden de compra': 'OCGDH33359', 'ID Proveedor': '1015' },
    { 'Orden de compra': 'OCGDH34320', 'ID Proveedor': '1015' },
    { 'Orden de compra': 'OCGDH34345', 'ID Proveedor': '1015' },
    { 'Orden de compra': 'OCGDH34555', 'ID Proveedor': '607368' },
  ];

  it('validates all 4 target POs against NetSuite 9541/9693 evidence', () => {
    for (const target of TARGET_WRONG_ORDERS) {
      const res = validateNetSuiteIdentity(target, [], sample9693);
      expect(res.valid).toBe(true);
      expect(res.vendorsIn9693).toEqual([target.correctVendorId]);
    }
  });

  it('rejects identity if NetSuite still associates PO with 992 FLEXICO', () => {
    const poisoned9693 = [...sample9693, { 'Orden de compra': 'OCGDH33359', 'ID Proveedor': '992' }];
    const res = validateNetSuiteIdentity(TARGET_WRONG_ORDERS[0], [], poisoned9693);
    expect(res.valid).toBe(false);
    expect(res.reason).toContain('992');
  });

  it('validates real netsuite-9541.json and netsuite-9693.json if present', () => {
    const p9541 = path.resolve(process.cwd(), 'netsuite-9541.json');
    const p9693 = path.resolve(process.cwd(), 'netsuite-9693.json');
    if (!fs.existsSync(p9541) || !fs.existsSync(p9693)) return;

    const raw9541 = JSON.parse(fs.readFileSync(p9541, 'utf8'));
    const raw9693 = JSON.parse(fs.readFileSync(p9693, 'utf8'));
    for (const target of TARGET_WRONG_ORDERS) {
      const res = validateNetSuiteIdentity(target, raw9541, raw9693);
      expect(res.valid).toBe(true);
    }
  });

  function createMockClient({ hasReferenceOnFirstPo = false } = {}) {
    const queries = [];
    let count = 74;
    const client = {
      queries,
      async query(sql, params = []) {
        queries.push({ sql: sql.trim(), params });
        const s = sql.trim().toUpperCase();
        if (s === 'BEGIN' || s === 'ROLLBACK' || s === 'COMMIT') return { rows: [] };
        if (s.startsWith('SELECT COUNT(*)::INT AS CNT FROM PURCHASE_ORDERS')) {
          return { rows: [{ cnt: count }] };
        }
        if (s.includes('INFORMATION_SCHEMA.TABLE_CONSTRAINTS')) {
          if (params[0] === 'purchase_orders') {
            return { rows: [{ table_name: 'appointments', column_name: 'purchase_order_id' }] };
          }
          return { rows: [] };
        }
        if (s.includes('INFORMATION_SCHEMA.COLUMNS')) {
          return { rows: [] };
        }
        if (s.includes('FROM PURCHASE_ORDERS PO') && s.includes('WHERE PO.ID = $1') && s.includes('JOIN SUPPLIERS')) {
          const target = TARGET_WRONG_ORDERS.find((t) => t.wrongUuid === params[0]);
          return {
            rows: target
              ? [{ id: target.wrongUuid, po_number: target.poNumber, supplier_id: 'sup-992', supplier_netsuite_id: '992' }]
              : [],
          };
        }
        if (s.includes('WHERE UPPER(TRIM(PO.PO_NUMBER))')) {
          return {
            rows: [
              {
                id: `correct-${params[0]}`,
                po_number: params[0],
                supplier_id: `sup-${params[1]}`,
                status: 'PENDING_RECEIPT',
                status_source: 'netsuite_status_sync',
                supplier_netsuite_id: params[1],
                line_count: 2,
              },
            ],
          };
        }
        if (s.startsWith('SELECT ID FROM PURCHASE_ORDER_LINES')) {
          return { rows: [{ id: `line-${params[0]}` }] };
        }
        if (s.includes('FROM "APPOINTMENTS"')) {
          const hit = hasReferenceOnFirstPo && params[0] === TARGET_WRONG_ORDERS[0].wrongUuid;
          return { rows: [{ cnt: hit ? 1 : 0 }] };
        }
        if (s.startsWith('DELETE FROM PURCHASE_ORDER_LINES')) return { rows: [] };
        if (s.startsWith('DELETE FROM PURCHASE_ORDERS')) {
          count -= 1;
          return { rows: [] };
        }
        if (s.includes('FROM PURCHASE_ORDERS PO WHERE PO.ID = $1')) {
          const poNum = String(params[0]).replace('correct-', '');
          const target = TARGET_WRONG_ORDERS.find((t) => t.poNumber === poNum);
          return {
            rows: [
              {
                id: params[0],
                po_number: poNum,
                supplier_id: `sup-${target.correctVendorId}`,
                status: 'PENDING_RECEIPT',
                status_source: 'netsuite_status_sync',
                line_count: 2,
              },
            ],
          };
        }
        if (s.includes('LEFT JOIN PURCHASE_ORDERS PO ON PO.ID = POL.PURCHASE_ORDER_ID')) {
          return { rows: [{ cnt: 0 }] };
        }
        return { rows: [] };
      },
    };
    return client;
  }

  it('deletes all 4 wrong POs in dry-run (74 -> 70), preserves correct ones, and rolls back', async () => {
    const client = createMockClient();
    const report = await runReconciliation({ client, apply: false, raw9541: [], raw9693: sample9693 });

    expect(report.mode).toBe('DRY_RUN');
    expect(report.beforeCount).toBe(74);
    expect(report.afterCount).toBe(70);
    expect(report.deleted).toHaveLength(4);
    expect(report.conflicts).toHaveLength(0);
    expect(report.correctOrdersPreserved).toHaveLength(4);
    expect(report.rolledBack).toBe(true);
    expect(report.committed).toBe(false);
  });

  it('blocks deletion and COMMIT when a commercial/documentary reference exists', async () => {
    const client = createMockClient({ hasReferenceOnFirstPo: true });
    await expect(
      runReconciliation({ client, apply: true, raw9541: [], raw9693: sample9693 }),
    ).rejects.toThrow('COMMIT blocked due to 1 conflict(s)');
  });
});
