import 'dotenv/config';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import pg from 'pg';

const { Pool } = pg;

export function normalizeItemCode(value) {
  return String(value ?? '').trim().toUpperCase().replace(/\s+/g, '');
}

function normalizeText(value) {
  return String(value ?? '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toUpperCase()
    .replace(/[^A-Z0-9.%]+/g, ' ')
    .trim()
    .replace(/\s+/g, ' ');
}

export function extractItemAttributes(description) {
  const norm = normalizeText(description);
  const dims = [
    ...new Set(
      (norm.replace(/(\d+(?:\.\d+)?)\s*(MM|CM|MTS|MT|M)\b/g, '$1$2').match(/\b\d+(?:\.\d+)?(?:MM|CM|MTS|MT|M)\b/g) || [])
        .map((d) => d.replace(/MTS$|MT$/, 'M')),
    ),
  ];
  const colorTokens = new Set();
  for (const t of norm.split(' ')) {
    if (['BLANCO', 'BLANCA'].includes(t)) colorTokens.add('BLANCO');
    else if (['CRUDO', 'CRUDA', 'NATURAL'].includes(t)) colorTokens.add('CRUDO_NATURAL');
    else if (['NEGRO', 'NEGRA'].includes(t)) colorTokens.add('NEGRO');
    else if (['ROJO', 'ROJA'].includes(t)) colorTokens.add('ROJO');
    else if (t === 'AZUL') colorTokens.add('AZUL');
    else if (t === 'VERDE') colorTokens.add('VERDE');
  }
  const familyTokens = new Set();
  for (const t of norm.split(' ')) {
    if (['CINT', 'CINTA', 'CINTAS', 'RIBETE'].includes(t)) familyTokens.add('CINTA');
    else if (['ELASTICO', 'ELASTICOS', 'CROCHET'].includes(t)) familyTokens.add('ELASTICO');
    else if (t === 'MANGUERA') familyTokens.add('MANGUERA');
    else if (t === 'TORNILLO') familyTokens.add('TORNILLO');
  }
  const compMatch = norm.match(/\b\d+%\s*[A-Z]+\b/g) || [];
  const rollMatch = norm.match(/\bROLLO\s+(?:(?:DE|CON)\s+)?(\d+(?:\.\d+)?)\s*(?:M|MT|MTR|MTS|METRO|METROS)\b/);
  return {
    families: [...familyTokens],
    dims,
    colors: [...colorTokens],
    compositions: [...new Set(compMatch.map((c) => c.replace(/\s+/g, ' ')))],
    rollMeters: rollMatch ? Number(rollMatch[1]) : null,
  };
}

export function resolveConsensusDescription(descriptions) {
  const cleaned = [...new Set(descriptions.map((d) => String(d ?? '').trim()).filter(Boolean))];
  if (!cleaned.length) {
    return { status: 'no_info', description: null, reason: 'Sin descripciones en archivo histórico', variants: [] };
  }
  if (cleaned.length === 1) {
    return { status: 'recoverable', description: cleaned[0], reason: 'Descripción única en archivo histórico', variants: cleaned };
  }

  const attrs = cleaned.map(extractItemAttributes);
  const allFamilies = new Set(attrs.flatMap((a) => a.families));
  if (allFamilies.size > 1) {
    return { status: 'ambiguous', description: null, reason: `Contradicción de tipo de producto: ${[...allFamilies].join(', ')}`, variants: cleaned };
  }
  const allColors = new Set(attrs.flatMap((a) => a.colors));
  if (allColors.size > 1) {
    return { status: 'ambiguous', description: null, reason: `Contradicción de color: ${[...allColors].join(', ')}`, variants: cleaned };
  }
  const dimSets = attrs.map((a) => a.dims.filter((d) => d.endsWith('MM') || d.endsWith('CM')));
  const nonEmptyDimSets = dimSets.filter((s) => s.length > 0);
  if (nonEmptyDimSets.length > 1) {
    const first = nonEmptyDimSets[0].join(',');
    if (nonEmptyDimSets.some((s) => s.join(',') !== first)) {
      return { status: 'ambiguous', description: null, reason: 'Contradicción de dimensiones', variants: cleaned };
    }
  }
  const compSets = attrs.map((a) => a.compositions.join(',')).filter(Boolean);
  if (new Set(compSets).size > 1) {
    return { status: 'ambiguous', description: null, reason: 'Contradicción de composición', variants: cleaned };
  }
  const rollMeters = attrs.map((a) => a.rollMeters).filter((v) => v !== null);
  if (new Set(rollMeters).size > 1) {
    return { status: 'ambiguous', description: null, reason: 'Contradicción de presentación (metros por rollo)', variants: cleaned };
  }

  const best = [...cleaned].sort((a, b) => b.length - a.length)[0];
  return {
    status: 'recoverable',
    description: best,
    reason: `Consenso entre ${cleaned.length} variantes compatibles`,
    variants: cleaned,
  };
}

function normalizeUnit(value) {
  const u = normalizeText(value);
  if (['ROLLO', 'ROLLOS', 'RL'].includes(u)) return 'ROLLO';
  if (['PZA', 'PZ', 'PIEZA', 'PIEZAS', 'EA', 'H87'].includes(u)) return 'PZA';
  if (['M', 'MT', 'MTR', 'MTS', 'METRO', 'METROS'].includes(u)) return 'METRO';
  if (['KG', 'KGM', 'KILO', 'KILOGRAMO', 'KILOGRAMOS'].includes(u)) return 'KG';
  return u;
}

export function buildHistoryByItemCode(rows) {
  const byCode = new Map();
  const unitsByCode = new Map();
  for (const row of rows) {
    const code = normalizeItemCode(row['Artículo']);
    const desc = String(row['Descripción'] ?? '').trim();
    const unit = normalizeUnit(row['Unidades']);
    if (!code || !desc) continue;
    const arr = byCode.get(code) || [];
    arr.push(desc);
    byCode.set(code, arr);
    if (unit) {
      const uSet = unitsByCode.get(code) || new Set();
      uSet.add(unit);
      unitsByCode.set(code, uSet);
    }
  }
  const resolved = new Map();
  for (const [code, descs] of byCode.entries()) {
    resolved.set(code, {
      ...resolveConsensusDescription(descs),
      units: [...(unitsByCode.get(code) || [])],
    });
  }
  return resolved;
}

export async function runEnrichMissingItemDescriptions({ apply = false, jsonPath = resolve(process.cwd(), 'netsuite-9693.json'), client } = {}) {
  const rows = JSON.parse(readFileSync(jsonPath, 'utf8'));
  const historyMap = buildHistoryByItemCode(Array.isArray(rows) ? rows : []);

  const ownPool = !client;
  let pool = null;
  let db = client;
  if (ownPool) {
    const missingVars = ['DB_HOST', 'DB_PORT', 'DB_USERNAME', 'DB_PASSWORD', 'DB_DATABASE']
      .filter((key) => !process.env[key]);
    if (missingVars.length) {
      throw new Error(`Faltan variables de entorno requeridas para PostgreSQL: ${missingVars.join(', ')}`);
    }
    pool = new Pool({
      host: process.env.DB_HOST,
      port: Number(process.env.DB_PORT),
      user: process.env.DB_USERNAME,
      password: process.env.DB_PASSWORD,
      database: process.env.DB_DATABASE,
    });
    db = await pool.connect();
  }

  try {
    const missingRes = await db.query(
      `SELECT pol.id::text AS line_id,
              po.po_number AS order_number,
              COALESCE(s.name, '') AS supplier_name,
              pol.item_name,
              COALESCE(pol.unit, '') AS current_unit,
              COALESCE(pol.description, '') AS current_description
       FROM purchase_order_lines pol
       JOIN purchase_orders po ON po.id = pol.purchase_order_id
       LEFT JOIN suppliers s ON s.id = po.supplier_id
       WHERE NULLIF(TRIM(pol.description), '') IS NULL
       ORDER BY po.po_number ASC, pol.line_number ASC`,
    );

    const missingLines = missingRes.rows;
    let recoverableCount = 0;
    let ambiguousCount = 0;
    let noInfoCount = 0;
    const proposals = [];

    for (const line of missingLines) {
      const code = normalizeItemCode(line.item_name);
      let match = historyMap.get(code) || { status: 'no_info', description: null, reason: 'Sin registros en netsuite-9693.json', variants: [], units: [] };
      const pgUnit = normalizeUnit(line.current_unit);
      if (match.status === 'recoverable' && pgUnit && Array.isArray(match.units) && match.units.length > 0 && !match.units.includes(pgUnit)) {
        match = {
          ...match,
          status: 'ambiguous',
          description: null,
          reason: `Contradicción de unidad: PostgreSQL "${line.current_unit}" vs histórico "${match.units.join(', ')}"`,
        };
      }
      if (match.status === 'recoverable') recoverableCount += 1;
      else if (match.status === 'ambiguous') ambiguousCount += 1;
      else noInfoCount += 1;
      proposals.push({
        lineId: line.line_id,
        orderNumber: line.order_number,
        supplierName: line.supplier_name,
        itemCode: line.item_name,
        currentDescription: line.current_description,
        status: match.status,
        proposedDescription: match.description,
        reason: match.reason,
      });
    }

    let updatedCount = 0;
    if (apply) {
      await db.query('BEGIN');
      try {
        for (const p of proposals) {
          if (p.status !== 'recoverable' || !p.proposedDescription) continue;
          const upd = await db.query(
            `UPDATE purchase_order_lines
             SET description = $2, updated_at = NOW()
             WHERE id = $1::uuid AND NULLIF(TRIM(description), '') IS NULL`,
            [p.lineId, p.proposedDescription],
          );
          updatedCount += upd.rowCount || 0;
        }
        await db.query('COMMIT');
      } catch (err) {
        await db.query('ROLLBACK');
        throw err;
      }
    }

    return {
      mode: apply ? 'apply' : 'dry-run',
      totalMissingLines: missingLines.length,
      totalHistoricalItems: historyMap.size,
      recoverableCount,
      ambiguousCount,
      noInfoCount,
      updatedCount,
      proposals,
    };
  } finally {
    if (ownPool) {
      if (db && typeof db.release === 'function') db.release();
      if (pool) await pool.end();
    }
  }
}

const isCli = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isCli) {
  const apply = process.argv.includes('--apply');
  runEnrichMissingItemDescriptions({ apply })
    .then((report) => {
      console.log(JSON.stringify(report, null, 2));
    })
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}
