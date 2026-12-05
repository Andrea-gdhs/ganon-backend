/**
 * Transactional reconciliation script for duplicate SYN- purchase_order_lines within the same PO.
 *
 * Usage:
 *   node scripts/reconcile-duplicate-purchase-order-lines.mjs --dry-run --netsuite-full-json=netsuite-9693.json
 *   node scripts/reconcile-duplicate-purchase-order-lines.mjs --apply   --netsuite-full-json=netsuite-9693.json
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const envPath = path.resolve(__dirname, '..', '.env');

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
export const normItemCode = (v) => normStr(v).replace(/^.*:\s*/, '');
const normNum = (v) => (v === null || v === undefined || v === '' ? null : Number(Number(v).toFixed(4)));

export function indexNetSuite9693ByOrderAndItem(rawJson) {
  const rows = Array.isArray(rawJson)
    ? rawJson
    : Array.isArray(rawJson?.orders)
      ? rawJson.orders
      : Array.isArray(rawJson?.data)
        ? rawJson.data
        : [];

  const byOrderItem = new Map();
  for (const row of rows) {
    const vendor = normStr(row['ID Proveedor'] ?? row.vendorId ?? '');
    const po = normPo(row['Orden de compra'] ?? row.orderNumber ?? row.po_number ?? '');
    const item = normItemCode(row['Artículo'] ?? row.itemId ?? row.item_id ?? row.item ?? '');
    if (!vendor || !po || !item) continue;

    const key = `${vendor}::${po}::${item}`;
    const entry = {
      vendorId: vendor,
      poNumber: po,
      internalId: String(row['ID interno'] ?? row.internalId ?? '').trim(),
      lineId: String(row['ID de línea'] ?? row.lineId ?? '').trim(),
      item,
      quantityOrdered: normNum(row['Cantidad Ordenada'] ?? row.quantityOrdered),
      quantityReceived: normNum(row['Cantidad Recibida'] ?? row.quantityReceived ?? 0),
    };
    if (!byOrderItem.has(key)) byOrderItem.set(key, []);
    byOrderItem.get(key).push(entry);
  }
  return byOrderItem;
}

async function discoverLineForeignKeys(client) {
  const { rows } = await client.query(
    `SELECT tc.table_name, kcu.column_name
     FROM information_schema.table_constraints tc
     JOIN information_schema.key_column_usage kcu
       ON tc.constraint_name = kcu.constraint_name AND tc.table_schema = kcu.table_schema
     JOIN information_schema.constraint_column_usage ccu
       ON tc.constraint_name = ccu.constraint_name AND tc.table_schema = ccu.table_schema
     WHERE tc.constraint_type = 'FOREIGN KEY'
       AND tc.table_schema = 'public'
       AND ccu.table_name = 'purchase_order_lines'
       AND ccu.column_name = 'id'`,
  );
  return rows;
}

export async function runLineReconciliation({ client, apply, raw9693 }) {
  const nsIndex = indexNetSuite9693ByOrderAndItem(raw9693);
  const report = {
    mode: apply ? 'APPLY' : 'DRY_RUN',
    totalCandidateGroups: 0,
    reconciledGroups: 0,
    conflictGroups: 0,
    linesDeleted: 0,
    referencesReassigned: [],
    reconciled: [],
    conflicts: [],
    rolledBack: false,
    committed: false,
  };

  await client.query('BEGIN');
  try {
    const lineFks = await discoverLineForeignKeys(client);

    const { rows: allLines } = await client.query(
      `SELECT pol.id, pol.purchase_order_id, pol.netsuite_line_id, pol.item_id, pol.item_name,
              pol.quantity_ordered, pol.quantity_received, pol.created_at,
              po.po_number, s.netsuite_vendor_id AS vendor_id
       FROM purchase_order_lines pol
       JOIN purchase_orders po ON po.id = pol.purchase_order_id
       JOIN suppliers s ON s.id = po.supplier_id
       ORDER BY po.po_number, pol.created_at ASC, pol.id ASC`,
    );

    // Group lines by (purchase_order_id, normalizedItemCode)
    const groups = new Map();
    for (const ln of allLines) {
      const code = normItemCode(ln.item_id || ln.item_name);
      if (!code) continue;
      const key = `${ln.purchase_order_id}::${code}`;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(ln);
    }

    for (const [, lines] of groups.entries()) {
      if (lines.length <= 1) continue;
      report.totalCandidateGroups += 1;

      const sample = lines[0];
      const vendor = normStr(sample.vendor_id);
      const po = normPo(sample.po_number);
      const item = normItemCode(sample.item_id || sample.item_name);
      const nsMatches = nsIndex.get(`${vendor}::${po}::${item}`) ?? [];

      if (nsMatches.length === 0) {
        report.conflictGroups += 1;
        report.conflicts.push({
          vendorId: vendor,
          poNumber: po,
          item,
          dbLineCount: lines.length,
          reason: 'no_netsuite_9693_evidence',
        });
        continue;
      }

      if (nsMatches.length > 1) {
        report.conflictGroups += 1;
        report.conflicts.push({
          vendorId: vendor,
          poNumber: po,
          item,
          dbLineCount: lines.length,
          nsLineCount: nsMatches.length,
          reason: 'multiple_legitimate_netsuite_lines',
        });
        continue;
      }

      const nsLine = nsMatches[0];
      const allSyn = lines.every((l) => String(l.netsuite_line_id ?? '').startsWith('SYN-'));
      if (!allSyn) {
        report.conflictGroups += 1;
        report.conflicts.push({
          vendorId: vendor,
          poNumber: po,
          item,
          dbLineCount: lines.length,
          reason: 'non_syn_duplicate_lines_require_review',
        });
        continue;
      }

      const orderedMismatch = lines.some(
        (l) => normNum(l.quantity_ordered) !== nsLine.quantityOrdered,
      );
      if (orderedMismatch) {
        report.conflictGroups += 1;
        report.conflicts.push({
          vendorId: vendor,
          poNumber: po,
          item,
          dbLineCount: lines.length,
          reason: 'quantity_ordered_mismatch_with_netsuite',
          nsQuantityOrdered: nsLine.quantityOrdered,
        });
        continue;
      }

      // Count FK references per line to pick canonical line
      const refCounts = new Map();
      for (const l of lines) {
        let total = 0;
        for (const fk of lineFks) {
          const { rows } = await client.query(
            `SELECT COUNT(*)::int AS cnt FROM "${fk.table_name}" WHERE "${fk.column_name}" = $1`,
            [l.id],
          );
          total += rows[0].cnt;
        }
        refCounts.set(l.id, total);
      }

      const sorted = [...lines].sort((a, b) => (refCounts.get(b.id) ?? 0) - (refCounts.get(a.id) ?? 0));
      const canonical = sorted[0];
      const duplicates = sorted.slice(1);

      for (const dup of duplicates) {
        for (const fk of lineFks) {
          const res = await client.query(
            `UPDATE "${fk.table_name}" SET "${fk.column_name}" = $1 WHERE "${fk.column_name}" = $2`,
            [canonical.id, dup.id],
          );
          if (res.rowCount > 0) {
            report.referencesReassigned.push({
              table: fk.table_name,
              column: fk.column_name,
              fromLineId: dup.id,
              toLineId: canonical.id,
              count: res.rowCount,
            });
          }
        }
        await client.query(`DELETE FROM purchase_order_lines WHERE id = $1`, [dup.id]);
        report.linesDeleted += 1;
      }

      await client.query(
        `UPDATE purchase_order_lines SET quantity_received = $2, updated_at = NOW() WHERE id = $1`,
        [canonical.id, nsLine.quantityReceived],
      );

      report.reconciledGroups += 1;
      report.reconciled.push({
        vendorId: vendor,
        poNumber: po,
        item,
        canonicalLineId: canonical.id,
        removedCount: duplicates.length,
        quantityOrdered: nsLine.quantityOrdered,
        quantityReceived: nsLine.quantityReceived,
      });
    }

    if (apply && report.conflictGroups === 0) {
      await client.query('COMMIT');
      report.committed = true;
    } else {
      await client.query('ROLLBACK');
      report.rolledBack = true;
      if (apply && report.conflictGroups > 0) {
        throw new Error(`COMMIT blocked due to ${report.conflictGroups} conflict group(s)`);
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
  const ns9693Arg = args.find((a) => a.startsWith('--netsuite-full-json='))?.split('=')[1] ?? 'netsuite-9693.json';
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
    const report = await runLineReconciliation({ client, apply, raw9693 });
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
