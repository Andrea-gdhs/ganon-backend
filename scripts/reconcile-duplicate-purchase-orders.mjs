/**
 * Transactional reconciliation script for duplicate purchase_orders (409 PURCHASE_ORDER_IDENTITY_CONFLICT).
 *
 * Usage:
 *   node scripts/reconcile-duplicate-purchase-orders.mjs --dry-run   (default, rolls back all changes)
 *   node scripts/reconcile-duplicate-purchase-orders.mjs --apply     (commits changes)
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
const normNum = (v) => (v === null || v === undefined || v === '' ? null : Number(Number(v).toFixed(4)));

export function areLinesEquivalent(a, b) {
  return (
    normStr(a.item_id) === normStr(b.item_id) &&
    normStr(a.item_name) === normStr(b.item_name) &&
    normStr(a.description) === normStr(b.description) &&
    normStr(a.unit) === normStr(b.unit) &&
    normNum(a.quantity_ordered) === normNum(b.quantity_ordered) &&
    normNum(a.quantity_received) === normNum(b.quantity_received) &&
    normNum(a.unit_price) === normNum(b.unit_price) &&
    normNum(a.amount) === normNum(b.amount)
  );
}

export function indexNetSuite9541(rawJson) {
  const index = new Map();
  const rows = Array.isArray(rawJson)
    ? rawJson
    : Array.isArray(rawJson?.orders)
      ? rawJson.orders
      : Array.isArray(rawJson?.data)
        ? rawJson.data
        : [];

  const addEntry = (poRaw, itemRaw, qtyOrdRaw, qtyRecRaw, amountRaw, descRaw) => {
    const po = normStr(poRaw).replace(/\s+/g, '');
    const item = normStr(itemRaw);
    if (!po || !item) return;
    const key = `${po}::${item}`;
    const entry = {
      poNumber: po,
      item,
      description: normStr(descRaw),
      quantityOrdered: normNum(qtyOrdRaw),
      quantityReceived: normNum(qtyRecRaw),
      amount: normNum(amountRaw),
    };
    if (!index.has(key)) {
      index.set(key, { unique: true, entry, count: 1 });
    } else {
      const existing = index.get(key);
      existing.unique = false;
      existing.count += 1;
    }
  };

  for (const row of rows) {
    if (Array.isArray(row.lines)) {
      const po = row.orderNumber || row.po_number || row.tranid || row['Orden de compra'] || '';
      for (const ln of row.lines) {
        addEntry(
          po,
          ln.itemId || ln.item_id || ln.item || ln['Artículo'],
          ln.quantityOrdered ?? ln.quantity_ordered ?? ln.quantity ?? ln['Cantidad Ordenada'],
          ln.quantityReceived ?? ln.quantity_received ?? ln['Cantidad Recibida'] ?? 0,
          ln.amount ?? ln['Importe Ordenado'],
          ln.description ?? ln['Descripción'],
        );
      }
    } else {
      addEntry(
        row['Orden de compra'] ?? row.orderNumber ?? row.po_number ?? row.tranid,
        row['Artículo'] ?? row.itemId ?? row.item_id ?? row.item,
        row['Cantidad Ordenada'] ?? row.quantityOrdered ?? row.quantity_ordered ?? row.quantity,
        row['Cantidad Recibida'] ?? row.quantityReceived ?? row.quantity_received ?? 0,
        row['Importe Ordenado'] ?? row.amount,
        row['Descripción'] ?? row.description,
      );
    }
  }
  return index;
}

export function indexNetSuite9693(rawJson) {
  const index = new Map();
  const rows = Array.isArray(rawJson)
    ? rawJson
    : Array.isArray(rawJson?.orders)
      ? rawJson.orders
      : Array.isArray(rawJson?.data)
        ? rawJson.data
        : [];

  for (const row of rows) {
    const vendor = normStr(row['ID Proveedor'] ?? row.vendorId ?? '');
    const po = normStr(row['Orden de compra'] ?? row.orderNumber ?? row.po_number ?? '').replace(/\s+/g, '');
    const item = normStr(row['Artículo'] ?? row.itemId ?? row.item_id ?? row.item ?? '');
    const lineId = String(row['ID de línea'] ?? row.lineId ?? '').trim();
    if (!po || !item) continue;
    const entry = {
      vendorId: vendor,
      internalId: String(row['ID interno'] ?? '').trim(),
      lineId,
      poNumber: po,
      item,
      description: normStr(row['Descripción'] ?? row.description),
      quantityOrdered: normNum(row['Cantidad Ordenada'] ?? row.quantityOrdered),
      quantityReceived: normNum(row['Cantidad Recibida'] ?? row.quantityReceived ?? 0),
      pendingQty: normNum(row['Cantidad Pendiente por Recibir'] ?? 0),
      status: String(row['Estado general OC'] ?? '').trim(),
      closed: row['Cerrado'] ?? null,
    };
    const key = `${vendor}::${po}::${item}`;
    if (!index.has(key)) {
      index.set(key, { unique: true, entry, count: 1 });
    } else {
      const existing = index.get(key);
      existing.unique = false;
      existing.count += 1;
    }
  }
  return index;
}

export function resolveLineWithNetSuiteEvidence(nsIndex, vendorId, poNumber, line, nsFullIndex = null) {
  const po = normStr(poNumber).replace(/\s+/g, '');
  const vendor = normStr(vendorId);
  const candidates = [normStr(line.item_id), normStr(line.item_name)].filter(Boolean);

  let hit9541 = null;
  if (nsIndex && nsIndex.size > 0) {
    for (const item of candidates) {
      const h = nsIndex.get(`${po}::${item}`);
      if (h) { hit9541 = h; break; }
    }
  }

  let hit9693 = null;
  if (nsFullIndex && nsFullIndex.size > 0 && vendor) {
    for (const item of candidates) {
      const h = nsFullIndex.get(`${vendor}::${po}::${item}`);
      if (h) { hit9693 = h; break; }
    }
  }

  if (hit9541?.unique && hit9693?.unique) {
    if (
      hit9541.entry.quantityOrdered !== hit9693.entry.quantityOrdered ||
      hit9541.entry.quantityReceived !== hit9693.entry.quantityReceived
    ) {
      return { resolved: null, reason: `CONTRADICTION_BETWEEN_9541_AND_9693 (${po})` };
    }
  }

  if (hit9541) {
    if (!hit9541.unique) return { resolved: null, reason: `AMBIGUOUS_9541_MATCH (${hit9541.count} rows for ${po})` };
    return { resolved: hit9541.entry, reason: 'MATCHED_9541' };
  }
  if (hit9693) {
    if (!hit9693.unique) return { resolved: null, reason: `AMBIGUOUS_9693_MATCH (${hit9693.count} rows for ${vendor}::${po})` };
    return { resolved: hit9693.entry, reason: 'MATCHED_9693' };
  }
  return { resolved: null, reason: `NOT_FOUND_IN_NETSUITE (${po}::${candidates[0] || 'NO_ITEM'})` };
}

export function isSynLineMatch(a, b) {
  const aSyn = String(a.netsuite_line_id || '').startsWith('SYN-');
  const bSyn = String(b.netsuite_line_id || '').startsWith('SYN-');
  if (!aSyn && !bSyn) return false;
  return (
    normStr(a.item_id) === normStr(b.item_id) &&
    normStr(a.item_name) === normStr(b.item_name) &&
    Number(a.line_number ?? 0) === Number(b.line_number ?? 0)
  );
}

export function pickCanonicalOrder(rows, refCountsByOrderId = new Map()) {
  const scored = rows.map((r) => {
    const refs = refCountsByOrderId.get(r.id) ?? 0;
    const hasPipe = String(r.netsuite_internal_id || '').includes('|') ? 1 : 0;
    return { row: r, refs, hasPipe };
  });
  scored.sort(
    (a, b) =>
      b.refs - a.refs ||
      b.hasPipe - a.hasPipe ||
      String(a.row.created_at || '').localeCompare(String(b.row.created_at || '')),
  );
  return scored[0].row;
}

export async function discoverForeignKeys(client, targetTable) {
  const res = await client.query(
    `
    SELECT
      tc.table_schema,
      tc.table_name,
      kcu.column_name
    FROM information_schema.table_constraints AS tc
    JOIN information_schema.key_column_usage AS kcu
      ON tc.constraint_name = kcu.constraint_name
      AND tc.table_schema = kcu.table_schema
    JOIN information_schema.constraint_column_usage AS ccu
      ON ccu.constraint_name = tc.constraint_name
      AND ccu.table_schema = tc.table_schema
    WHERE tc.constraint_type = 'FOREIGN KEY'
      AND ccu.table_schema = 'public'
      AND ccu.table_name = $1
      AND ccu.column_name = 'id'
    ORDER BY tc.table_name, kcu.column_name
    `,
    [targetTable],
  );
  return res.rows.filter(
    (r) => !(r.table_name === 'purchase_order_lines' && targetTable === 'purchase_orders'),
  );
}

async function countReferences(client, fkList, id) {
  let total = 0;
  for (const fk of fkList) {
    const r = await client.query(
      `SELECT COUNT(*)::int AS cnt FROM "${fk.table_schema}"."${fk.table_name}" WHERE "${fk.column_name}" = $1`,
      [id],
    );
    total += r.rows[0]?.cnt ?? 0;
  }
  return total;
}

async function reassignReferences(client, fkList, fromId, toId) {
  const moved = [];
  for (const fk of fkList) {
    const res = await client.query(
      `UPDATE "${fk.table_schema}"."${fk.table_name}" SET "${fk.column_name}" = $1 WHERE "${fk.column_name}" = $2`,
      [toId, fromId],
    );
    if (res.rowCount > 0) {
      moved.push({ table: `${fk.table_schema}.${fk.table_name}`, column: fk.column_name, rows: res.rowCount });
    }
  }
  return moved;
}

async function main() {
  const args = process.argv.slice(2);
  const dryRun = !args.includes('--apply');
  const nsArg = args.find((a) => a.startsWith('--netsuite-json='));
  const nsJsonPath = nsArg ? nsArg.slice('--netsuite-json='.length) : null;
  const nsIndex = nsJsonPath && fs.existsSync(nsJsonPath)
    ? indexNetSuite9541(JSON.parse(fs.readFileSync(nsJsonPath, 'utf8')))
    : null;
  const nsFullArg = args.find((a) => a.startsWith('--netsuite-full-json='));
  const nsFullJsonPath = nsFullArg ? nsFullArg.slice('--netsuite-full-json='.length) : null;
  const nsFullIndex = nsFullJsonPath && fs.existsSync(nsFullJsonPath)
    ? indexNetSuite9693(JSON.parse(fs.readFileSync(nsFullJsonPath, 'utf8')))
    : null;
  const env = { ...loadEnv(envPath), ...process.env };
  const client = new pg.Client({
    host: env.DB_HOST || '127.0.0.1',
    port: Number(env.DB_PORT || 5432),
    user: env.DB_USER || 'postgres',
    password: env.DB_PASSWORD || '',
    database: env.DB_NAME || 'ganon_portal',
  });

  await client.connect();
  console.log(`[reconcile] Mode: ${dryRun ? 'DRY-RUN (no changes will be committed)' : 'APPLY'}`);

  try {
    await client.query('BEGIN');
    const orderFks = await discoverForeignKeys(client, 'purchase_orders');
    const lineFks = await discoverForeignKeys(client, 'purchase_order_lines');

    const dupGroupsRes = await client.query(`
      SELECT
        supplier_id,
        UPPER(REGEXP_REPLACE(BTRIM(po_number), '[[:space:]]+', '', 'g')) AS normalized_po,
        COUNT(*) AS cnt
      FROM public.purchase_orders
      GROUP BY supplier_id, UPPER(REGEXP_REPLACE(BTRIM(po_number), '[[:space:]]+', '', 'g'))
      HAVING COUNT(*) > 1
      ORDER BY normalized_po
    `);

    console.log(`[reconcile] Duplicate groups found: ${dupGroupsRes.rowCount}`);
    const report = {
      reconciled: [],
      conflicts: [],
      summary: { totalGroups: dupGroupsRes.rowCount, reconciledGroups: 0, conflictGroups: 0, identicalLinesMerged: 0 },
    };

    for (const grp of dupGroupsRes.rows) {
      const rowsRes = await client.query(
        `
        SELECT id, supplier_id, po_number, netsuite_internal_id, created_at
        FROM public.purchase_orders
        WHERE supplier_id = $1
          AND UPPER(REGEXP_REPLACE(BTRIM(po_number), '[[:space:]]+', '', 'g')) = $2
        FOR UPDATE
        `,
        [grp.supplier_id, grp.normalized_po],
      );

      const refCounts = new Map();
      for (const r of rowsRes.rows) {
        refCounts.set(r.id, await countReferences(client, orderFks, r.id));
      }

      const canonical = pickCanonicalOrder(rowsRes.rows, refCounts);
      const duplicates = rowsRes.rows.filter((r) => r.id !== canonical.id);

      const canonLinesRes = await client.query(
        `SELECT * FROM public.purchase_order_lines WHERE purchase_order_id = $1`,
        [canonical.id],
      );
      const canonLines = canonLinesRes.rows;

      let groupHasConflict = false;
      const groupConflicts = [];
      const lineActions = [];
      const referencesReassigned = [];

      for (const dup of duplicates) {
        const dupLinesRes = await client.query(
          `SELECT * FROM public.purchase_order_lines WHERE purchase_order_id = $1`,
          [dup.id],
        );

        for (const dl of dupLinesRes.rows) {
          const matchById = canonLines.find((cl) => String(cl.netsuite_line_id) === String(dl.netsuite_line_id));
          const matchBySyn = !matchById ? canonLines.find((cl) => isSynLineMatch(cl, dl)) : null;
          const matchedCanon = matchById || matchBySyn;

          if (!matchedCanon) {
            lineActions.push({ type: 'MOVE_LINE', dupLineId: dl.id, netsuiteLineId: dl.netsuite_line_id });
          } else if (areLinesEquivalent(matchedCanon, dl)) {
            lineActions.push({
              type: 'MERGE_IDENTICAL_LINE',
              dupLineId: dl.id,
              canonLineId: matchedCanon.id,
              netsuiteLineId: dl.netsuite_line_id,
              synMatched: Boolean(matchBySyn),
            });
          } else {
            const vendorId = String(canonical.netsuite_internal_id || '').includes('|')
              ? String(canonical.netsuite_internal_id).split('|')[0]
              : '';
            const nsResult = resolveLineWithNetSuiteEvidence(nsIndex, vendorId, grp.normalized_po, matchedCanon, nsFullIndex);
            if (nsResult?.resolved) {
              lineActions.push({
                type: 'RESOLVE_WITH_NETSUITE',
                dupLineId: dl.id,
                canonLineId: matchedCanon.id,
                netsuiteLineId: dl.netsuite_line_id,
                authoritative: nsResult.resolved,
              });
            } else {
              groupHasConflict = true;
              const diffFields = [];
              if (normStr(matchedCanon.item_id) !== normStr(dl.item_id)) diffFields.push('item_id');
              if (normStr(matchedCanon.item_name) !== normStr(dl.item_name)) diffFields.push('item_name');
              if (normStr(matchedCanon.description) !== normStr(dl.description)) diffFields.push('description');
              if (normStr(matchedCanon.unit) !== normStr(dl.unit)) diffFields.push('unit');
              if (normNum(matchedCanon.quantity_ordered) !== normNum(dl.quantity_ordered)) diffFields.push('quantity_ordered');
              if (normNum(matchedCanon.quantity_received) !== normNum(dl.quantity_received)) diffFields.push('quantity_received');
              if (normNum(matchedCanon.unit_price) !== normNum(dl.unit_price)) diffFields.push('unit_price');
              if (normNum(matchedCanon.amount) !== normNum(dl.amount)) diffFields.push('amount');
              groupConflicts.push({
                dupOrderId: dup.id,
                dupLineId: dl.id,
                canonLineId: matchedCanon.id,
                netsuiteLineId: dl.netsuite_line_id,
                diffFields,
                nsRejectionReason: nsResult?.reason || 'NO_NETSUITE_EVIDENCE',
                canonQtyOrdered: matchedCanon.quantity_ordered,
                dupQtyOrdered: dl.quantity_ordered,
                canonQtyReceived: matchedCanon.quantity_received,
                dupQtyReceived: dl.quantity_received,
              });
            }
          }
        }
      }

      if (groupHasConflict) {
        report.conflicts.push({
          supplierId: grp.supplier_id,
          poNumber: grp.normalized_po,
          canonicalId: canonical.id,
          duplicateIds: duplicates.map((d) => d.id),
          conflicts: groupConflicts,
        });
        report.summary.conflictGroups++;
        continue;
      }

      for (const act of lineActions) {
        if (act.type === 'MOVE_LINE') {
          await client.query(
            `UPDATE public.purchase_order_lines SET purchase_order_id = $1, updated_at = NOW() WHERE id = $2`,
            [canonical.id, act.dupLineId],
          );
        } else if (act.type === 'MERGE_IDENTICAL_LINE') {
          const movedLineRefs = await reassignReferences(client, lineFks, act.dupLineId, act.canonLineId);
          referencesReassigned.push(...movedLineRefs);
          await client.query(`DELETE FROM public.purchase_order_lines WHERE id = $1`, [act.dupLineId]);
          report.summary.identicalLinesMerged++;
        } else if (act.type === 'RESOLVE_WITH_NETSUITE') {
          const movedLineRefs = await reassignReferences(client, lineFks, act.dupLineId, act.canonLineId);
          referencesReassigned.push(...movedLineRefs);
          await client.query(
            `UPDATE public.purchase_order_lines
             SET quantity_ordered = COALESCE($2::numeric, quantity_ordered),
                 quantity_received = COALESCE($3::numeric, quantity_received),
                 updated_at = NOW()
             WHERE id = $1`,
            [act.canonLineId, act.authoritative.quantityOrdered, act.authoritative.quantityReceived],
          );
          await client.query(`DELETE FROM public.purchase_order_lines WHERE id = $1`, [act.dupLineId]);
          report.summary.identicalLinesMerged++;
        }
      }

      for (const dup of duplicates) {
        const movedOrderRefs = await reassignReferences(client, orderFks, dup.id, canonical.id);
        referencesReassigned.push(...movedOrderRefs);
        await client.query(`DELETE FROM public.purchase_orders WHERE id = $1`, [dup.id]);
      }

      report.reconciled.push({
        supplierId: grp.supplier_id,
        poNumber: grp.normalized_po,
        canonicalId: canonical.id,
        canonicalNetsuiteId: canonical.netsuite_internal_id,
        mergedDuplicateIds: duplicates.map((d) => d.id),
        lineActionsCount: lineActions.length,
        referencesReassigned,
      });
      report.summary.reconciledGroups++;
    }

    // Pre-commit integrity validation inside transaction
    const remainingDups = await client.query(`
      SELECT COUNT(*)::int AS cnt FROM (
        SELECT 1 FROM public.purchase_orders
        GROUP BY supplier_id, UPPER(REGEXP_REPLACE(BTRIM(po_number), '[[:space:]]+', '', 'g'))
        HAVING COUNT(*) > 1
      ) t
    `);
    const orphanLines = await client.query(`
      SELECT COUNT(*)::int AS cnt FROM public.purchase_order_lines pol
      LEFT JOIN public.purchase_orders po ON po.id = pol.purchase_order_id
      WHERE po.id IS NULL
    `);
    report.validation = {
      remainingDuplicateGroups: remainingDups.rows[0]?.cnt ?? 0,
      orphanLines: orphanLines.rows[0]?.cnt ?? 0,
    };
    if (report.validation.remainingDuplicateGroups > 0 && report.summary.conflictGroups === 0) {
      throw new Error(`Pre-commit validation failed: ${report.validation.remainingDuplicateGroups} duplicate groups remain.`);
    }
    if (report.validation.orphanLines > 0) {
      throw new Error(`Pre-commit validation failed: ${report.validation.orphanLines} orphan purchase_order_lines found.`);
    }

    if (dryRun) {
      await client.query('ROLLBACK');
      console.log('[reconcile] DRY-RUN complete. Rolled back.');
    } else {
      await client.query('COMMIT');
      console.log('[reconcile] APPLY complete. Committed.');
    }

    console.log(JSON.stringify(report, null, 2));
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('[reconcile] Error, rolled back:', err);
    process.exitCode = 1;
  } finally {
    await client.end();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void main();
}
