/**
 * Transactional reconciliation script for 4 historical purchase_orders wrongly associated with 992 FLEXICO.
 *
 * Usage:
 *   node scripts/reconcile-wrong-supplier-orders.mjs --dry-run --netsuite-json=netsuite-9541.json --netsuite-full-json=netsuite-9693.json
 *   node scripts/reconcile-wrong-supplier-orders.mjs --apply   --netsuite-json=netsuite-9541.json --netsuite-full-json=netsuite-9693.json
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const envPath = path.resolve(__dirname, '..', '.env');

export const TARGET_WRONG_ORDERS = [
  {
    poNumber: 'OCGDH33359',
    wrongUuid: '46fc28df-0063-4545-990e-5dc62cd6b1a5',
    wrongVendorId: '992',
    wrongSupplierName: 'FLEXICO',
    correctVendorId: '1015',
    correctSupplierName: 'INTELTEX',
  },
  {
    poNumber: 'OCGDH34320',
    wrongUuid: 'e094a7f0-ea9b-4f2c-b719-66dca4fcf96c',
    wrongVendorId: '992',
    wrongSupplierName: 'FLEXICO',
    correctVendorId: '1015',
    correctSupplierName: 'INTELTEX',
  },
  {
    poNumber: 'OCGDH34345',
    wrongUuid: '12479b18-1047-4efd-a3a1-effc6056b58f',
    wrongVendorId: '992',
    wrongSupplierName: 'FLEXICO',
    correctVendorId: '1015',
    correctSupplierName: 'INTELTEX',
  },
  {
    poNumber: 'OCGDH34555',
    wrongUuid: 'c0c3b494-3b47-4d89-927a-51780c772a22',
    wrongVendorId: '992',
    wrongSupplierName: 'FLEXICO',
    correctVendorId: '607368',
    correctSupplierName: 'PRODUCTORA SOLTEX',
  },
];

export function loadEnv(file) {
  if (!fs.existsSync(file)) return {};
  return Object.fromEntries(
    fs
      .readFileSync(file, 'utf8')
      .split(/\r?\n/)
      .filter((line) => line.trim() && !line.trim().startsWith('#') && line.includes('='))
      .map((line) => {
        const idx = line.indexOf('=');
        return [line.slice(0, idx).trim(), line.slice(idx + 1).trim()];
      }),
  );
}

const normStr = (v) => String(v ?? '').trim().replace(/\s+/g, ' ').toUpperCase();
const normPo = (v) => normStr(v).replace(/\s+/g, '');

function extractRows(rawJson) {
  if (Array.isArray(rawJson)) return rawJson;
  if (Array.isArray(rawJson?.orders)) return rawJson.orders;
  if (Array.isArray(rawJson?.data)) return rawJson.data;
  return [];
}

/**
 * Validates PO + supplier identity against NetSuite 9541 and 9693 JSON exports.
 * Confirms the PO belongs to `correctVendorId` and does NOT belong to `wrongVendorId`.
 */
export function validateNetSuiteIdentity(target, raw9541, raw9693) {
  const poNorm = normPo(target.poNumber);
  const wrongVendor = normStr(target.wrongVendorId);
  const correctVendor = normStr(target.correctVendorId);

  const vendorsIn9693 = new Set();
  for (const row of extractRows(raw9693)) {
    const po = normPo(row['Orden de compra'] ?? row.orderNumber ?? row.po_number ?? row.tranid);
    if (po !== poNorm) continue;
    const vendor = normStr(row['ID Proveedor'] ?? row.vendorId ?? row.supplierId ?? '');
    if (vendor) vendorsIn9693.add(vendor);
  }

  const matchesIn9541 = [];
  for (const row of extractRows(raw9541)) {
    const po = normPo(row['Orden de compra'] ?? row.orderNumber ?? row.po_number ?? row.tranid);
    if (po !== poNorm) continue;
    const vendor = normStr(row['ID Proveedor'] ?? row.vendorId ?? row.supplierId ?? '');
    matchesIn9541.push({ po, vendor });
  }

  if (vendorsIn9693.has(wrongVendor)) {
    return {
      valid: false,
      reason: `NetSuite 9693 still associates ${target.poNumber} with wrong vendor ${target.wrongVendorId}`,
      vendorsIn9693: [...vendorsIn9693],
      matchesIn9541Count: matchesIn9541.length,
    };
  }

  if (!vendorsIn9693.has(correctVendor)) {
    return {
      valid: false,
      reason: `NetSuite 9693 does not confirm ${target.poNumber} for correct vendor ${target.correctVendorId}`,
      vendorsIn9693: [...vendorsIn9693],
      matchesIn9541Count: matchesIn9541.length,
    };
  }

  const wrongIn9541 = matchesIn9541.some((m) => m.vendor && m.vendor === wrongVendor);
  if (wrongIn9541) {
    return {
      valid: false,
      reason: `NetSuite 9541 associates ${target.poNumber} with wrong vendor ${target.wrongVendorId}`,
      vendorsIn9693: [...vendorsIn9693],
      matchesIn9541Count: matchesIn9541.length,
    };
  }

  return {
    valid: true,
    vendorsIn9693: [...vendorsIn9693],
    matchesIn9541Count: matchesIn9541.length,
  };
}

async function discoverForeignKeys(client, targetTable) {
  const { rows } = await client.query(
    `SELECT
       tc.table_name,
       kcu.column_name
     FROM information_schema.table_constraints tc
     JOIN information_schema.key_column_usage kcu
       ON tc.constraint_name = kcu.constraint_name
      AND tc.table_schema = kcu.table_schema
     JOIN information_schema.constraint_column_usage ccu
       ON tc.constraint_name = ccu.constraint_name
      AND tc.table_schema = ccu.table_schema
     WHERE tc.constraint_type = 'FOREIGN KEY'
       AND tc.table_schema = 'public'
       AND ccu.table_name = $1
       AND ccu.column_name = 'id'`,
    [targetTable],
  );
  return rows;
}

async function discoverNonFkColumns(client) {
  const { rows } = await client.query(
    `SELECT table_name, column_name, data_type
     FROM information_schema.columns
     WHERE table_schema = 'public'
       AND table_name NOT IN ('purchase_orders', 'purchase_order_lines')
       AND (
         column_name IN ('purchase_order_id', 'purchase_order_line_id', 'po_number')
         OR data_type IN ('json', 'jsonb')
       )`,
  );
  return rows;
}

/**
 * Checks direct FK references (excluding purchase_order_lines) and indirect/JSON references
 * to the wrong PO UUID or its line UUIDs.
 */
async function findReferencesToWrongOrder(client, wrongUuid, lineIds, poFks, lineFks, nonFkCols) {
  const references = [];

  for (const fk of poFks) {
    if (fk.table_name === 'purchase_order_lines') continue;
    const { rows } = await client.query(
      `SELECT COUNT(*)::int AS cnt FROM "${fk.table_name}" WHERE "${fk.column_name}" = $1`,
      [wrongUuid],
    );
    if (rows[0].cnt > 0) {
      references.push({ type: 'fk_po', table: fk.table_name, column: fk.column_name, count: rows[0].cnt });
    }
  }

  if (lineIds.length > 0) {
    for (const fk of lineFks) {
      const { rows } = await client.query(
        `SELECT COUNT(*)::int AS cnt FROM "${fk.table_name}" WHERE "${fk.column_name}" = ANY($1::uuid[])`,
        [lineIds],
      );
      if (rows[0].cnt > 0) {
        references.push({ type: 'fk_line', table: fk.table_name, column: fk.column_name, count: rows[0].cnt });
      }
    }
  }

  const fkSet = new Set([
    ...poFks.map((f) => `${f.table_name}.${f.column_name}`),
    ...lineFks.map((f) => `${f.table_name}.${f.column_name}`),
  ]);

  for (const col of nonFkCols) {
    if (fkSet.has(`${col.table_name}.${col.column_name}`)) continue;
    if (col.column_name === 'purchase_order_id') {
      const { rows } = await client.query(
        `SELECT COUNT(*)::int AS cnt FROM "${col.table_name}" WHERE "${col.column_name}"::text = $1`,
        [wrongUuid],
      );
      if (rows[0].cnt > 0) {
        references.push({ type: 'non_fk_po_id', table: col.table_name, column: col.column_name, count: rows[0].cnt });
      }
    } else if (col.column_name === 'purchase_order_line_id' && lineIds.length > 0) {
      const { rows } = await client.query(
        `SELECT COUNT(*)::int AS cnt FROM "${col.table_name}" WHERE "${col.column_name}"::text = ANY($1::text[])`,
        [lineIds],
      );
      if (rows[0].cnt > 0) {
        references.push({ type: 'non_fk_line_id', table: col.table_name, column: col.column_name, count: rows[0].cnt });
      }
    } else if (col.data_type === 'json' || col.data_type === 'jsonb') {
      const { rows } = await client.query(
        `SELECT COUNT(*)::int AS cnt FROM "${col.table_name}" WHERE "${col.column_name}"::text ILIKE $1`,
        [`%${wrongUuid}%`],
      );
      if (rows[0].cnt > 0) {
        references.push({ type: 'json_uuid', table: col.table_name, column: col.column_name, count: rows[0].cnt });
      }
    }
  }

  return references;
}

export async function runReconciliation({ client, apply, raw9541, raw9693 }) {
  const report = {
    mode: apply ? 'APPLY' : 'DRY_RUN',
    beforeCount: 0,
    afterCount: 0,
    deleted: [],
    conflicts: [],
    correctOrdersPreserved: [],
    rolledBack: false,
    committed: false,
  };

  await client.query('BEGIN');
  try {
    const { rows: countBefore } = await client.query('SELECT COUNT(*)::int AS cnt FROM purchase_orders');
    report.beforeCount = countBefore[0].cnt;

    const poFks = await discoverForeignKeys(client, 'purchase_orders');
    const lineFks = await discoverForeignKeys(client, 'purchase_order_lines');
    const nonFkCols = await discoverNonFkColumns(client);

    // Snapshot correct orders before any changes to guarantee they are untouched.
    const correctSnapshots = [];

    for (const target of TARGET_WRONG_ORDERS) {
      const nsCheck = validateNetSuiteIdentity(target, raw9541, raw9693);
      if (!nsCheck.valid) {
        report.conflicts.push({ poNumber: target.poNumber, wrongUuid: target.wrongUuid, reason: nsCheck.reason });
        continue;
      }

      const { rows: wrongRows } = await client.query(
        `SELECT po.id, po.po_number, po.supplier_id, s.netsuite_vendor_id AS supplier_netsuite_id
         FROM purchase_orders po
         JOIN suppliers s ON s.id = po.supplier_id
         WHERE po.id = $1`,
        [target.wrongUuid],
      );

      if (wrongRows.length === 0) {
        report.conflicts.push({
          poNumber: target.poNumber,
          wrongUuid: target.wrongUuid,
          reason: 'Wrong PO UUID not found in purchase_orders',
        });
        continue;
      }

      const wrongOrder = wrongRows[0];
      if (normStr(wrongOrder.supplier_netsuite_id) !== normStr(target.wrongVendorId)) {
        report.conflicts.push({
          poNumber: target.poNumber,
          wrongUuid: target.wrongUuid,
          reason: `Expected wrong supplier ${target.wrongVendorId}, found ${wrongOrder.supplier_netsuite_id}`,
        });
        continue;
      }

      const { rows: correctRows } = await client.query(
        `SELECT po.id, po.po_number, po.supplier_id, po.status, po.status_source,
                s.netsuite_vendor_id AS supplier_netsuite_id,
                (SELECT COUNT(*)::int FROM purchase_order_lines pol WHERE pol.purchase_order_id = po.id) AS line_count
         FROM purchase_orders po
         JOIN suppliers s ON s.id = po.supplier_id
         WHERE UPPER(TRIM(po.po_number)) = UPPER(TRIM($1))
           AND UPPER(TRIM(s.netsuite_vendor_id)) = UPPER(TRIM($2))`,
        [target.poNumber, target.correctVendorId],
      );

      if (correctRows.length !== 1) {
        report.conflicts.push({
          poNumber: target.poNumber,
          wrongUuid: target.wrongUuid,
          reason: `Expected 1 correct PO for vendor ${target.correctVendorId}, found ${correctRows.length}`,
        });
        continue;
      }

      correctSnapshots.push(correctRows[0]);

      const { rows: wrongLines } = await client.query(
        `SELECT id FROM purchase_order_lines WHERE purchase_order_id = $1`,
        [target.wrongUuid],
      );
      const lineIds = wrongLines.map((l) => l.id);

      const refs = await findReferencesToWrongOrder(client, target.wrongUuid, lineIds, poFks, lineFks, nonFkCols);
      if (refs.length > 0) {
        report.conflicts.push({
          poNumber: target.poNumber,
          wrongUuid: target.wrongUuid,
          reason: 'Commercial or documentary references exist for wrong FLEXICO PO; manual review required',
          references: refs,
        });
        continue;
      }

      await client.query(`DELETE FROM purchase_order_lines WHERE purchase_order_id = $1`, [target.wrongUuid]);
      await client.query(`DELETE FROM purchase_orders WHERE id = $1`, [target.wrongUuid]);

      report.deleted.push({
        poNumber: target.poNumber,
        wrongUuid: target.wrongUuid,
        deletedLines: lineIds.length,
        correctUuid: correctRows[0].id,
        correctVendorId: target.correctVendorId,
      });
    }

    // Verify correct orders were not modified
    for (const snap of correctSnapshots) {
      const { rows: afterSnap } = await client.query(
        `SELECT po.id, po.po_number, po.supplier_id, po.status, po.status_source,
                (SELECT COUNT(*)::int FROM purchase_order_lines pol WHERE pol.purchase_order_id = po.id) AS line_count
         FROM purchase_orders po WHERE po.id = $1`,
        [snap.id],
      );
      if (
        afterSnap.length !== 1 ||
        afterSnap[0].supplier_id !== snap.supplier_id ||
        afterSnap[0].status !== snap.status ||
        afterSnap[0].line_count !== snap.line_count
      ) {
        throw new Error(`Integrity check failed: correct PO ${snap.po_number} (${snap.id}) was modified`);
      }
      report.correctOrdersPreserved.push({ poNumber: snap.po_number, id: snap.id, lineCount: snap.line_count });
    }

    // Verify no orphan lines exist
    const { rows: orphanRows } = await client.query(
      `SELECT COUNT(*)::int AS cnt
       FROM purchase_order_lines pol
       LEFT JOIN purchase_orders po ON po.id = pol.purchase_order_id
       WHERE po.id IS NULL`,
    );
    if (orphanRows[0].cnt > 0) {
      throw new Error(`Integrity check failed: ${orphanRows[0].cnt} orphan purchase_order_lines detected`);
    }

    const { rows: countAfter } = await client.query('SELECT COUNT(*)::int AS cnt FROM purchase_orders');
    report.afterCount = countAfter[0].cnt;

    if (apply && report.conflicts.length === 0) {
      await client.query('COMMIT');
      report.committed = true;
    } else {
      await client.query('ROLLBACK');
      report.rolledBack = true;
      if (apply && report.conflicts.length > 0) {
        throw new Error(`COMMIT blocked due to ${report.conflicts.length} conflict(s)`);
      }
    }
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    report.rolledBack = true;
    throw err;
  }

  return report;
}

async function main() {
  const args = process.argv.slice(2);
  const apply = args.includes('--apply');
  const ns9541Arg = args.find((a) => a.startsWith('--netsuite-json='))?.split('=')[1] ?? 'netsuite-9541.json';
  const ns9693Arg = args.find((a) => a.startsWith('--netsuite-full-json='))?.split('=')[1] ?? 'netsuite-9693.json';

  const raw9541 = JSON.parse(fs.readFileSync(path.resolve(__dirname, '..', ns9541Arg), 'utf8'));
  const raw9693 = JSON.parse(fs.readFileSync(path.resolve(__dirname, '..', ns9693Arg), 'utf8'));

  const env = { ...loadEnv(envPath), ...process.env };
  const client = new pg.Client({
    host: env.DB_HOST || 'localhost',
    port: Number(env.DB_PORT || 5432),
    user: env.DB_USERNAME || env.DB_USER || 'postgres',
    password: env.DB_PASSWORD || '',
    database: env.DB_DATABASE || env.DB_NAME || 'ganon',
  });

  await client.connect();
  try {
    const report = await runReconciliation({ client, apply, raw9541, raw9693 });
    console.log(JSON.stringify(report, null, 2));
  } finally {
    await client.end();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error('ERROR:', err.message);
    process.exit(1);
  });
}
