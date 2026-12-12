import { createHash } from 'crypto';
export type MatchStatus = 'validated' | 'review_required' | 'blocked';

export interface InvoiceMatchLine {
  currency?: string | null;
  orderNumber: string;
  lineId: string;
  lineNumber?: number | string | null;
  itemCode: string;
  description: string;
  unit: string;
  unitPrice: string | number | null;
  priceIncludesTax?: boolean | null;
  syncSource?: string | null;
  taxRate?: string | number | null;
  quantityOrdered: string | number | null;
  physicalDelivered: string | number | null;
  committedQuantity: string | number | null;
  availableQuantity: string | number | null;
}

export interface InvoiceMatchOrder {
  orderNumber: string;
  lines: InvoiceMatchLine[];
}

export interface InvoiceMatchEquivalence {
  supplierItemCode: string;
  ganonItemCode: string;
  status: 'pending' | 'approved';
  supplierUnit?: string | null;
  ganonUnit?: string | null;
  unitConversionFactor?: number | string | null;
}

export interface ProposedEquivalence {
  supplierItemCode: string;
  ganonItemCode: string;
  supplierUnit: string | null;
  ganonUnit: string | null;
  unitConversionFactor: number | null;
  reason: string;
}

export interface InvoiceAnalysisLine {
  orderNumber: string;
  code: string;
  xmlCode: string;
  pdfCode: string;
  description: string;
  xmlDescription: string;
  pdfDescription: string;
  quantity: string | number | null;
  unit: string;
  unitPrice: string | number | null;
  amount: string | number | null;
  taxRate?: string | number | null;
  taxAmount?: string | number | null;
  invoiceUuid: string;
  invoiceNumber: string;
  fileName: string;
  lineNumber?: string | number;
  unitKey?: string;
}

export interface InvoiceAnalysis {
  currency?: string | null;
  uuid: string;
  number: string;
  supplierRfc: string;
  supplierName?: string;
  receiverRfc: string;
  orderNumbers: string[];
  subtotal: string | number | null;
  total: string | number | null;
  taxRate?: string | number | null;
  taxAmount?: string | number | null;
  lines: InvoiceAnalysisLine[];
}

interface DecimalFraction {
  numerator: bigint;
  denominator: bigint;
}

function scalarText(value: unknown): string {
  return typeof value === 'string' || typeof value === 'number'
    ? String(value)
    : '';
}

function parseDecimal(value: unknown): DecimalFraction | null {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const raw = String(value).trim();
  const match = raw.match(/^([+-]?)(\d+)(?:\.(\d*))?(?:e([+-]?\d+))?$/i);
  if (!match) return null;

  const fraction = match[3] || '';
  const exponent = Number(match[4] || 0) - fraction.length;
  if (!Number.isSafeInteger(exponent) || Math.abs(exponent) > 1000) return null;
  const digits = `${match[2]}${fraction}`.replace(/^0+(?=\d)/, '');
  let numerator = BigInt(digits || '0');
  if (match[1] === '-') numerator = -numerator;
  if (exponent >= 0) {
    numerator *= 10n ** BigInt(exponent);
    return { numerator, denominator: 1n };
  }
  return { numerator, denominator: 10n ** BigInt(-exponent) };
}

function decimalEquals(left: unknown, right: unknown): boolean {
  const a = parseDecimal(left);
  const b = parseDecimal(right);
  return Boolean(a && b && a.numerator * b.denominator === b.numerator * a.denominator);
}

function decimalAtMost(left: unknown, right: unknown): boolean {
  const a = parseDecimal(left);
  const b = parseDecimal(right);
  return Boolean(a && b && a.numerator * b.denominator <= b.numerator * a.denominator);
}

function decimalProductEquals(left: unknown, right: unknown, expected: unknown): boolean {
  const a = parseDecimal(left);
  const b = parseDecimal(right);
  const c = parseDecimal(expected);
  return Boolean(
    a && b && c &&
    a.numerator * b.numerator * c.denominator ===
      c.numerator * a.denominator * b.denominator,
  );
}

function decimalSumEquals(values: unknown[], expected: unknown): boolean {
  const parsed = values.map(parseDecimal);
  const target = parseDecimal(expected);
  if (!target || parsed.some((value) => !value)) return false;
  const sum = (parsed as DecimalFraction[]).reduce<DecimalFraction>(
    (result, value) => ({
      numerator:
        result.numerator * value.denominator +
        value.numerator * result.denominator,
      denominator: result.denominator * value.denominator,
    }),
    { numerator: 0n, denominator: 1n },
  );
  return sum.numerator * target.denominator === target.numerator * sum.denominator;
}

function addDecimals(left: DecimalFraction, right: DecimalFraction): DecimalFraction {
  return {
    numerator:
      left.numerator * right.denominator + right.numerator * left.denominator,
    denominator: left.denominator * right.denominator,
  };
}

function decimalFractionAtMost(value: DecimalFraction, limit: unknown): boolean {
  const parsedLimit = parseDecimal(limit);
  return Boolean(
    parsedLimit &&
    value.numerator * parsedLimit.denominator <= parsedLimit.numerator * value.denominator,
  );
}

function decimalFractionToString(value: DecimalFraction): string {
  let denominator = value.denominator;
  let scale = 0;
  while (denominator > 1n && denominator % 10n === 0n) {
    denominator /= 10n;
    scale += 1;
  }
  if (denominator !== 1n) return (Number(value.numerator) / Number(value.denominator)).toString();
  const negative = value.numerator < 0n;
  const digits = (negative ? -value.numerator : value.numerator).toString().padStart(scale + 1, '0');
  if (!scale) return `${negative ? '-' : ''}${digits}`;
  const whole = digits.slice(0, -scale);
  const fraction = digits.slice(-scale).replace(/0+$/, '');
  return `${negative ? '-' : ''}${whole}${fraction ? `.${fraction}` : ''}`;
}

export function normalizePurchaseOrderNumber(value: unknown): string {
  const compact = scalarText(value)
    .normalize('NFKC')
    .toUpperCase()
    .replace(/[\s./_-]+/g, '');
  return compact.replace(/^OC(?=[A-Z]*\d)/, '');
}

function normalizeCode(value: unknown): string {
  return scalarText(value)
    .normalize('NFKC')
    .trim()
    .toUpperCase()
    .replace(/\s+/g, '');
}

function normalizeRfc(value: unknown): string {
  return scalarText(value).toUpperCase().replace(/[\s-]+/g, '');
}

function fiscalNumber(value: unknown): number | null {
  if (typeof value !== 'number' && typeof value !== 'string') return null;
  if (typeof value === 'string' && value.trim() === '') return null;

  const parsed = Number(value);

  return Number.isFinite(parsed) && parsed >= 0
    ? parsed
    : null;
}

function resolveLineTaxRate(
  invoiceLine: InvoiceAnalysisLine,
  _invoice: InvoiceAnalysis,
  _poLine: InvoiceMatchLine,
): number | null {
  const rate = fiscalNumber(invoiceLine.taxRate);

  if (rate === null || rate > 1) return null;

  return rate;
}

function normalizeDescription(value: unknown): string {
  return normalizeNominalInches(scalarText(value))
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, ' ')
    .trim()
    .replace(/\s+/g, ' ');
}

function normalizeUnit(value: unknown): string {
  const raw = scalarText(value).trim().toUpperCase();
  if (['PZA', 'PZ', 'PIEZA', 'PIEZAS', 'EA', 'H87'].includes(raw)) return 'PZA';
  if (['KG', 'KGM', 'KILO', 'KILOGRAMO', 'KILOGRAMOS'].includes(raw)) return 'KG';
  if (['M', 'MT', 'MTR', 'METRO', 'METROS'].includes(raw)) return 'METRO';
  if (['ROLLO', 'ROLLOS', 'RL'].includes(raw)) return 'ROLLO';
  return raw;
}

function extractMetersPerRoll(description: unknown): number | null {
  const text = normalizeDescription(description);
  if (!text) return null;
  const match = text.match(/\bROLLO\s+(?:(?:DE|CON)\s+)?(\d+(?:\.\d+)?)\s*(?:M|MT|MTR|MTS|METRO|METROS)\b/)
    || text.match(/\b(\d+(?:\.\d+)?)\s*(?:M|MT|MTR|MTS|METRO|METROS)\s*(?:X\s*ROLLO|POR\s*ROLLO|ROLLO)\b/);
  if (!match) return null;
  const value = Number(match[1]);
  return Number.isFinite(value) && value > 0 ? value : null;
}

function resolveUnitConversion(params: {
  invoiceUnit: string;
  poUnit: string;
  equivalence?: {
    supplierUnit?: string | null;
    ganonUnit?: string | null;
    unitConversionFactor?: number | string | null;
  } | null;
  invoiceDescriptions: string[];
  poDescription: string;
}): { factor: number; source: 'equivalence' | 'presentation' } | null {
  const invU = normalizeUnit(params.invoiceUnit);
  const poU = normalizeUnit(params.poUnit);
  if (!invU || !poU || invU === poU) return null;

  const eqFactor = Number(params.equivalence?.unitConversionFactor);
  if (Number.isFinite(eqFactor) && eqFactor > 0) {
    const eqSupU = params.equivalence?.supplierUnit ? normalizeUnit(params.equivalence.supplierUnit) : invU;
    const eqGanU = params.equivalence?.ganonUnit ? normalizeUnit(params.equivalence.ganonUnit) : poU;
    if (eqSupU === invU && eqGanU === poU) {
      return { factor: eqFactor, source: 'equivalence' };
    }
  }

  if (invU === 'METRO' && poU === 'ROLLO') {
    const meters = extractMetersPerRoll(params.poDescription)
      || params.invoiceDescriptions.map(extractMetersPerRoll).find((v) => v !== null)
      || null;
    if (meters) return { factor: 1 / meters, source: 'presentation' };
  }
  if (invU === 'ROLLO' && poU === 'METRO') {
    const meters = extractMetersPerRoll(params.poDescription)
      || params.invoiceDescriptions.map(extractMetersPerRoll).find((v) => v !== null)
      || null;
    if (meters) return { factor: meters, source: 'presentation' };
  }
  return null;
}

function normalizeNominalInches(text: string): string {
  return text
    .replace(/\b1\s*\/\s*2\s*(?:"|''|\b(?:PULGADA|PULGADAS|IN)\b)/gi, ' 12 MM ')
    .replace(/\b3\s*\/\s*4\s*(?:"|''|\b(?:PULGADA|PULGADAS|IN)\b)/gi, ' 19 MM ')
    .replace(/\b1\s*(?:"|''|\b(?:PULGADA|PULGADAS|IN)\b)/gi, ' 25 MM ');
}

function extractDimensions(text: string): string[] {
  const withInches = normalizeNominalInches(scalarText(text));
  const norm = normalizeDescription(withInches).replace(/(\d+(?:\.\d+)?)\s*(MM|CM|MTS|MT|M)\b/g, '$1$2');
  const matches = norm.match(/\b\d+(?:\.\d+)?(?:MM|CM|MTS|MT|M)\b/g) || [];
  return [...new Set(matches.map((m) => m.replace(/MTS$|MT$/, 'M')))];
}

function extractColors(text: string): string[] {
  const norm = normalizeDescription(text);
  const colorMap: Record<string, string> = {
    BLANCO: 'BLANCO',
    BLANCA: 'BLANCO',
    CRUDO: 'CRUDO',
    CRUDA: 'CRUDO',
    NATURAL: 'CRUDO',
    NEGRO: 'NEGRO',
    NEGRA: 'NEGRO',
    AZUL: 'AZUL',
    CIELO: 'AZUL_CIELO',
    CELESTE: 'AZUL_CIELO',
    CEIL: 'AZUL_CIELO',
    ROJO: 'ROJO',
    ROJA: 'ROJO',
    VERDE: 'VERDE',
    AMARILLO: 'AMARILLO',
    AMARILLA: 'AMARILLO',
    NARANJA: 'NARANJA',
    GRIS: 'GRIS',
    BEIGE: 'BEIGE',
    CAFE: 'CAFE',
    ROSA: 'ROSA',
    MORADO: 'MORADO',
    VIOLETA: 'MORADO',
  };
  const found = new Set<string>();
  if (/\bAZUL\s+CIELO\b/.test(norm)) {
    found.add('AZUL_CIELO');
  }
  for (const t of norm.split(' ')) {
    if (t === 'AZUL' && found.has('AZUL_CIELO')) continue;
    if (colorMap[t]) found.add(colorMap[t]);
  }
  return [...found];
}

function extractProductFamilies(text: string): string[] {
  const norm = normalizeDescription(text);
  const familyMap: Record<string, string> = {
    CINT: 'CINTA',
    CINTA: 'CINTA',
    CINTAS: 'CINTA',
    RIBETE: 'CINTA',
    ELASTICO: 'ELASTICO',
    ELASTICOS: 'ELASTICO',
    CROCHET: 'ELASTICO',
    MANGUERA: 'MANGUERA',
    TORNILLO: 'TORNILLO',
    BOLSA: 'BOLSA',
    CAJA: 'CAJA',
    ETIQUETA: 'ETIQUETA',
    HILO: 'HILO',
    CORDON: 'CORDON',
    CABLE: 'CABLE',
  };
  const found = new Set<string>();
  for (const token of norm.split(' ')) {
    if (familyMap[token]) found.add(familyMap[token]);
  }
  return [...found];
}

function hasAttributeContradiction(invoiceDescriptions: string[], poDescription: string): boolean {
  const poFamilies = extractProductFamilies(poDescription);
  const invFamilies = [...new Set(invoiceDescriptions.flatMap(extractProductFamilies))];
  if (poFamilies.length > 0 && invFamilies.length > 0) {
    const familyOverlap = invFamilies.some((f) => poFamilies.includes(f));
    if (!familyOverlap) return true;
  }
  const poDims = extractDimensions(poDescription);
  const invDims = [...new Set(invoiceDescriptions.flatMap(extractDimensions))];
  if (poDims.length > 0 && invDims.length > 0) {
    const dimOverlap = invDims.some((d) => poDims.includes(d));
    if (!dimOverlap) return true;
  }
  const poColors = extractColors(poDescription);
  const invColors = [...new Set(invoiceDescriptions.flatMap(extractColors))];
  if (poColors.length > 0 && invColors.length > 0) {
    const colorOverlap = invColors.some((c) => poColors.includes(c));
    if (!colorOverlap) return true;
  }
  return false;
}

function descriptionSimilarityScore(invoiceDescriptions: string[], poDescription: string): number {
  const tokenize = (text: string) =>
    normalizeDescription(normalizeNominalInches(text))
      .replace(/\bNATURAL\b/g, 'CRUDO')
      .replace(/\bBLANCA\b/g, 'BLANCO')
      .replace(/(\d+)(MM|CM|MTS|MT|M|KG|PZ|PZA)\b/g, '$1 $2')
      .split(' ')
      .filter((t) => t.length >= 2 || /^\d+$/.test(t));
  const poNorm = normalizeDescription(poDescription);
  if (!poNorm) return 0;
  const poTokens = new Set(tokenize(poDescription));
  if (!poTokens.size) return 0;

  let best = 0;
  for (const desc of invoiceDescriptions) {
    const invNorm = normalizeDescription(desc);
    if (!invNorm) continue;
    if (invNorm === poNorm) return 1;
    const invTokens = new Set(tokenize(desc));
    if (!invTokens.size) continue;
    let overlap = 0;
    for (const token of invTokens) {
      if (poTokens.has(token)) overlap += 1;
    }
    const union = new Set([...invTokens, ...poTokens]).size;
    const jaccard = union > 0 ? overlap / union : 0;
    const invoiceRecall = overlap >= 3 ? overlap / invTokens.size : 0;
    const score = Math.max(jaccard, invoiceRecall);
    if (score > best) best = score;
  }
  return best;
}

function normalizedInvoiceIdentity(invoice: InvoiceAnalysis): string[] {
  const uuid = invoice.uuid.trim().toUpperCase();
  const number = normalizeCode(invoice.number);
  return [
    ...(uuid ? [`UUID:${uuid}`] : []),
    ...(number ? [`NUMBER:${number}`] : []),
  ];
}

function lineCodes(line: InvoiceAnalysisLine): string[] {
  return [...new Set([line.xmlCode, line.pdfCode, line.code].map(normalizeCode).filter(Boolean))];
}

export function compareInvoiceAnalyses(params: {
  expectedSupplierRfc: string | null;
  reservedOrders: InvoiceMatchOrder[];
  invoices: InvoiceAnalysis[];
  equivalences: InvoiceMatchEquivalence[];
  duplicateInvoiceIdentities?: string[];
  duplicateDetected?: boolean;
  documentInconsistencies?: string[];
}): Record<string, unknown> & {
  status: MatchStatus;
  confirmedOrders: string[];
  releasedOrders: string[];
  documentedLinesByOrder: Record<string, Array<Record<string, unknown>>>;
  invoices: Array<Record<string, unknown>>;
  inconsistencies: string[];
} {
  const inconsistencies: string[] = [...(params.documentInconsistencies || [])];
  const documentValidationStatus = params.documentInconsistencies?.length
    ? 'review_required'
    : 'validated';
  const duplicateIds = new Set(params.duplicateInvoiceIdentities || []);
  const reservedByCanonical = new Map<string, InvoiceMatchOrder[]>();
  for (const order of params.reservedOrders) {
    const key = normalizePurchaseOrderNumber(order.orderNumber);
    const list = reservedByCanonical.get(key) || [];
    list.push(order);
    reservedByCanonical.set(key, list);
  }

  const seenIdentities = new Set<string>();
  let duplicateFound = Boolean(params.duplicateDetected);
  for (const invoice of params.invoices) {
    for (const identity of normalizedInvoiceIdentity(invoice)) {
      if (seenIdentities.has(identity) || duplicateIds.has(identity)) {
        duplicateFound = true;
        inconsistencies.push(`La factura ${invoice.number || invoice.uuid || 'sin folio'} ya fue registrada.`);
      }
      seenIdentities.add(identity);
    }
  }
  if (duplicateFound) {
    return {
      status: 'blocked',
      documentValidationStatus,
      confirmedOrders: [],
      releasedOrders: [],
      documentedLinesByOrder: {},
      invoices: params.invoices.map((invoice) => ({
        uuid: invoice.uuid,
        number: invoice.number,
        supplierRfc: invoice.supplierRfc,
        receiverRfc: invoice.receiverRfc,
        subtotal: invoice.subtotal,
        total: invoice.total,
      currency: invoice.currency ?? null,
        rfcValidated: false,
        candidateOrders: [],
        identifiedOrders: [],
        matchMethod: null,
        evidence: [],
        matchedLines: [],
        unmatchedLines: invoice.lines,
        differences: [],
        inconsistencies: ['Factura duplicada.'],
        reviewReason: 'El UUID o folio ya está asociado a una factura previamente validada.',
        status: 'blocked',
      })),
      inconsistencies: [...new Set(inconsistencies)],
      reviewReason: 'Se detectó una factura duplicada.',
    };
  }

  const invoicesWithoutIdentity = params.invoices.filter(
    (invoice) => !invoice.uuid.trim() && !normalizeCode(invoice.number),
  );
  if (invoicesWithoutIdentity.length) {
    inconsistencies.push('Una o más facturas no tienen UUID ni folio para validar duplicados.');
  }

  const expectedRfc = normalizeRfc(params.expectedSupplierRfc);
  const invoicesWithRfcMismatch = params.invoices.filter(
    (invoice) => !expectedRfc || !normalizeRfc(invoice.supplierRfc) ||
      normalizeRfc(invoice.supplierRfc) !== expectedRfc,
  );
  if (invoicesWithRfcMismatch.length) {
    for (const invoice of invoicesWithRfcMismatch) {
      inconsistencies.push(
        !expectedRfc
          ? 'El proveedor no tiene RFC registrado para validar la factura.'
          : !normalizeRfc(invoice.supplierRfc)
            ? `La factura ${invoice.number || invoice.uuid || 'sin folio'} no contiene RFC del emisor.`
            : `El RFC ${invoice.supplierRfc} de la factura no coincide con el RFC del proveedor de la cita.`,
      );
    }
    return {
      status: 'blocked',
      documentValidationStatus,
      confirmedOrders: [],
      releasedOrders: [],
      documentedLinesByOrder: {},
      invoices: params.invoices.map((invoice) => ({
        uuid: invoice.uuid,
        number: invoice.number,
        supplierRfc: invoice.supplierRfc,
        receiverRfc: invoice.receiverRfc,
        subtotal: invoice.subtotal,
        total: invoice.total,
      currency: invoice.currency ?? null,
        rfcValidated: normalizeRfc(invoice.supplierRfc) === expectedRfc && Boolean(expectedRfc),
        candidateOrders: [],
        identifiedOrders: [],
        matchMethod: null,
        evidence: [],
        matchedLines: [],
        unmatchedLines: invoice.lines,
        differences: [],
        inconsistencies,
        reviewReason: 'La identidad fiscal del proveedor no pudo validarse.',
        status: 'blocked',
      })),
      inconsistencies: [...new Set(inconsistencies)],
      reviewReason: 'RFC de proveedor ausente o no coincidente.',
    };
  }

  const equivalences = params.equivalences.map((equivalence) => ({
    ...equivalence,
    supplierCode: normalizeCode(equivalence.supplierItemCode),
    ganonCode: normalizeCode(equivalence.ganonItemCode),
  }));
  const documentedLinesByOrder: Record<string, Array<Record<string, unknown>>> = {};
  const totalByLine = new Map<string, DecimalFraction>();
  const matchResults: Array<Record<string, unknown>> = [];
  const identifiedOrderNumbers = new Set<string>();
  const proposedEquivalences: ProposedEquivalence[] = [];
  let hasReviewIssue = invoicesWithoutIdentity.length > 0 ||
    Boolean(params.documentInconsistencies?.length);

  for (const invoice of params.invoices) {
    const invoiceIssues: string[] = [];
    const evidence: string[] = [];
    const matchedLines: Array<Record<string, unknown>> = [];
    const unmatchedLines: Array<Record<string, unknown>> = [];
    const differences: Array<Record<string, unknown>> = [];
    const invoiceOrderNumbers = [...new Set([
      ...invoice.orderNumbers,
      ...invoice.lines.map((line) => line.orderNumber),
    ].map((order) => String(order || '').trim()).filter(Boolean))];
    const matchedInvoiceOrders = new Map<string, InvoiceMatchOrder[]>();
    for (const orderNumber of invoiceOrderNumbers) {
      const candidates = reservedByCanonical.get(normalizePurchaseOrderNumber(orderNumber)) || [];
      matchedInvoiceOrders.set(orderNumber, candidates);
      if (!candidates.length) {
        invoiceIssues.push(`La OC detectada "${orderNumber}" no pertenece a las OCs reservadas en la cita.`);
      } else if (candidates.length > 1) {
        invoiceIssues.push(`La OC "${orderNumber}" coincide con varias OCs reservadas después de normalizar.`);
      }
    }

    const invoiceCandidateOrders = new Set<string>();
    for (const matches of matchedInvoiceOrders.values()) {
      for (const order of matches) invoiceCandidateOrders.add(order.orderNumber);
    }
    const invoiceIdentifiedOrders = new Set<string>();
    const invoiceMethods = new Set<string>();
    const invoiceAmountValues: Array<unknown> = [];

    for (const invoiceLine of invoice.lines) {
      if (invoiceLine.amount !== null && invoiceLine.amount !== undefined) {
        invoiceAmountValues.push(invoiceLine.amount);
      }
      const sourceOrder = invoiceLine.orderNumber.trim();
      const evidenceOrderNumber = sourceOrder ||
        (invoiceOrderNumbers.length === 1 ? invoiceOrderNumbers[0] : '');
      const sourceOrderMatches = evidenceOrderNumber
        ? matchedInvoiceOrders.get(evidenceOrderNumber) || []
        : [];
      const scope = sourceOrderMatches.length
        ? sourceOrderMatches
        : invoiceOrderNumbers.length
          ? [...new Set(Array.from(matchedInvoiceOrders.values()).flat())]
          : params.reservedOrders;
      const codes = lineCodes(invoiceLine);
      const descriptions = [
        invoiceLine.xmlDescription,
        invoiceLine.pdfDescription,
        invoiceLine.description,
      ].map(normalizeDescription).filter(Boolean);

      const candidates: Array<{
        order: InvoiceMatchOrder;
        line: InvoiceMatchLine;
        kind: 'exact_code' | 'approved_equivalence' | 'pending_equivalence' | 'description_only';
        matchedCode: string;
        descriptionMatch: boolean;
        lineNumberMatch: boolean;
        effectiveQuantity: string | number | null;
        effectiveUnitPrice: string | number | null;
        conversionFactor: number | null;
        fiscalDiagnostic: Record<string, unknown>;
        issues: string[];
      }> = [];
      for (const order of scope) {
        for (const line of order.lines) {
          const itemCode = normalizeCode(line.itemCode);
          const exactCode = Boolean(itemCode && codes.includes(itemCode));
          const approvedMatch = equivalences.find(
            (equivalence) => equivalence.status === 'approved' &&
              codes.includes(equivalence.supplierCode) &&
              equivalence.ganonCode === itemCode,
          );
          const pendingMatch = equivalences.find(
            (equivalence) => equivalence.status === 'pending' &&
              codes.includes(equivalence.supplierCode) &&
              equivalence.ganonCode === itemCode,
          );
          const descriptionMatch = descriptions.includes(normalizeDescription(line.description));
          const hasPoDescription = Boolean(normalizeDescription(line.description));
          const similarityScore = descriptionMatch
            ? 1
            : descriptionSimilarityScore(descriptions, line.description);
          const attributeContradiction = hasPoDescription
            ? hasAttributeContradiction(descriptions, line.description)
            : false;
          const validPendingMatch = pendingMatch && hasPoDescription && !attributeContradiction
            ? pendingMatch
            : undefined;
          const lineNumberMatch =
            invoiceLine.lineNumber !== undefined &&
            invoiceLine.lineNumber !== null &&
            invoiceLine.lineNumber !== '' &&
            line.lineNumber !== undefined &&
            line.lineNumber !== null &&
            line.lineNumber !== '' &&
            Number(invoiceLine.lineNumber) === Number(line.lineNumber);
          const progressiveMatch =
            !exactCode &&
            !approvedMatch &&
            !validPendingMatch &&
            !descriptionMatch &&
            hasPoDescription &&
            !attributeContradiction &&
            (similarityScore >= 0.35 || (lineNumberMatch && similarityScore >= 0.25));
          if (!exactCode && !approvedMatch && !validPendingMatch && !descriptionMatch && !progressiveMatch) continue;

          const kind = exactCode
            ? 'exact_code'
            : approvedMatch
              ? 'approved_equivalence'
              : validPendingMatch
                ? 'pending_equivalence'
                : 'description_only';
          const issues: string[] = [];
          const quantity = invoiceLine.quantity;
          const unitPrice = invoiceLine.unitPrice;
          const amount = invoiceLine.amount;
          const available = line.availableQuantity;

          const conversion = resolveUnitConversion({
            invoiceUnit: invoiceLine.unit,
            poUnit: line.unit,
            equivalence: approvedMatch || pendingMatch || null,
            invoiceDescriptions: descriptions,
            poDescription: line.description,
          });
          const effectiveQuantity = conversion && parseDecimal(quantity)
            ? Number(quantity) * conversion.factor
            : quantity;
          const effectiveUnitPrice = conversion && parseDecimal(unitPrice)
            ? Number(unitPrice) / conversion.factor
            : unitPrice;

          const effectiveQuantityNum = Number(effectiveQuantity);
          const availableNum = Number(available);
          if (!parseDecimal(effectiveQuantity) || !decimalAtMost(effectiveQuantity, available) || effectiveQuantityNum <= 0) {
            if (conversion) {
              const excess = Math.max(0, Number((effectiveQuantityNum - availableNum).toFixed(6)));
              issues.push(
                `${line.itemCode}: se facturan ${effectiveQuantityNum} ${line.unit || 'unidades'} (${String(quantity)} ${invoiceLine.unit || ''}) y solamente existen ${availableNum} ${line.unit || 'unidades'} disponibles. Excedente: ${excess}.`,
              );
            } else {
              issues.push(`Cantidad ${String(quantity)} supera el saldo disponible o no es válida.`);
            }
          }
          if (!invoiceLine.unit || !line.unit ||
              (normalizeUnit(invoiceLine.unit) !== normalizeUnit(line.unit) && !conversion)) {
            issues.push(`Unidad incompatible: factura "${invoiceLine.unit || 'sin unidad'}" vs OC "${line.unit || 'sin unidad'}".`);
          }
          const taxRate = resolveLineTaxRate(invoiceLine, invoice, line);
          const poPrice = fiscalNumber(line.unitPrice);
          const invoicePrice = fiscalNumber(effectiveUnitPrice);
          const originalAmount = fiscalNumber(invoiceLine.amount);
          const taxAmount = fiscalNumber(invoiceLine.taxAmount);
          const poTaxRate = fiscalNumber(line.taxRate);

          const validPrices =
            poPrice !== null &&
            invoicePrice !== null &&
            Boolean(parseDecimal(effectiveUnitPrice)) &&
            Boolean(parseDecimal(line.unitPrice));

          const directMatch =
            validPrices &&
            decimalEquals(effectiveUnitPrice, line.unitPrice);

          const consistentTax =
            taxRate !== null &&
            originalAmount !== null &&
            originalAmount > 0 &&
            taxAmount !== null &&
            Math.abs(originalAmount * taxRate - taxAmount) <= 0.01;

          const normalizedPoPrice =
            poPrice !== null && taxRate !== null && consistentTax
              ? Number((poPrice / (1 + taxRate)).toFixed(8))
              : null;

          const normalizedDifference =
            normalizedPoPrice !== null && invoicePrice !== null
              ? Number((normalizedPoPrice - invoicePrice).toFixed(8))
              : null;

          const fiscalMatch =
            validPrices &&
            taxRate !== null &&
            consistentTax &&
            normalizedDifference !== null &&
            Math.abs(normalizedDifference) <= 0.00005;

          const fiscalSourcePolicy = process.env.NETSUITE_SUITELET2_PRICE_BASIS === 'gross'
            && line.syncSource === 'suitelet_2';

          const verifiedFiscalBasis =
            (
              line.priceIncludesTax === true ||
              (
                fiscalSourcePolicy &&
                line.priceIncludesTax !== false
              )
            ) &&
            poTaxRate !== null &&
            taxRate !== null &&
            Math.abs(poTaxRate - taxRate) <= 0.000001;

          let fiscalStatus = 'DIFERENCIA_COMERCIAL_REAL';

          if (directMatch && line.priceIncludesTax !== true) {
            fiscalStatus = 'PRECIO_COINCIDENTE_DIRECTO';
          } else if (fiscalMatch && verifiedFiscalBasis) {
            fiscalStatus = 'PRECIO_COINCIDENTE_FISCAL';
          } else if (
            fiscalMatch &&
            taxRate !== null &&
            taxRate > 0 &&
            line.priceIncludesTax !== false
          ) {
            fiscalStatus = 'POSIBLE_COINCIDENCIA_FISCAL';
          } else if (
            !validPrices ||
            !consistentTax ||
            line.priceIncludesTax === true
          ) {
            fiscalStatus = 'INFORMACION_FISCAL_INSUFICIENTE';
          }

          // GANON COMMERCIAL PRICE TOLERANCE

          const commercialBasisVerified =
            validPrices &&
            consistentTax &&
            poTaxRate !== null &&
            taxRate !== null &&
            Math.abs(poTaxRate - taxRate) <= 0.000001 &&
            (
              verifiedFiscalBasis ||
              line.priceIncludesTax === false
            );

          const commercialPoPrice =
            commercialBasisVerified
              ? verifiedFiscalBasis
                ? normalizedPoPrice
                : poPrice
              : null;

          const commercialQuantity = Number(effectiveQuantity);

          const configuredTolerancePct = Number(
            process.env.GANON_PRICE_TOLERANCE_PCT ?? '0.5'
          );

          const commercialTolerancePct =
            Number.isFinite(configuredTolerancePct) &&
            configuredTolerancePct > 0 &&
            configuredTolerancePct <= 0.5
              ? configuredTolerancePct
              : 0;

          const commercialUnitDifference =
            commercialPoPrice !== null &&
            commercialPoPrice > 0 &&
            invoicePrice !== null &&
            invoicePrice > 0
              ? Number(
                  Math.abs(commercialPoPrice - invoicePrice).toFixed(8)
                )
              : null;

          const commercialVariationPct =
            commercialUnitDifference !== null &&
            commercialPoPrice !== null &&
            commercialPoPrice > 0
              ? commercialUnitDifference / commercialPoPrice * 100
              : null;

          const commercialAmountDifference =
            commercialUnitDifference !== null &&
            Number.isFinite(commercialQuantity) &&
            commercialQuantity > 0
              ? commercialUnitDifference * commercialQuantity
              : null;

          const commercialWithinTolerance =
            commercialBasisVerified &&
            commercialVariationPct !== null &&
            commercialUnitDifference !== null &&
            commercialAmountDifference !== null &&
            commercialUnitDifference > 0.00005 &&
            commercialVariationPct <= commercialTolerancePct;

          const invoiceCurrency = String(
            invoice.currency ?? ''
          ).trim().toUpperCase();

          const poCurrency = String(
            line.currency ?? ''
          ).trim().toUpperCase();

          const authorizedCurrency = String(
            process.env.GANON_PRICE_TOLERANCE_CURRENCY ?? 'MXN'
          ).trim().toUpperCase();

          const currencyVerified =
            authorizedCurrency === 'MXN' &&
            invoiceCurrency === authorizedCurrency &&
            poCurrency === authorizedCurrency;

          const commercialTolerance = {
            invoiceCurrency,
            poCurrency,
            currencyVerified,
            basisVerified: commercialBasisVerified,
            referencePoPrice: commercialPoPrice,
            invoicePrice,
            quantity: commercialQuantity,
            unitDifference: commercialUnitDifference,
            variationPct: commercialVariationPct,
            amountDifference: commercialAmountDifference,
            tolerancePct: commercialTolerancePct,
            withinTolerance:
              commercialWithinTolerance && currencyVerified,
            priceIssue: null as string | null,
          };

          const fiscalDiagnostic = {
            commercialTolerance,
            status: fiscalStatus,
            originalPoPrice: poPrice,
            originalInvoicePrice: fiscalNumber(invoiceLine.unitPrice),
            invoiceUnitPrice: invoicePrice,
            taxRate,
            taxAmount,
            normalizedPoPrice,
            originalDifference:
              poPrice !== null && invoicePrice !== null
                ? Number((poPrice - invoicePrice).toFixed(8))
                : null,
            normalizedDifference,
            verifiedFiscalBasis,
            syncSource: line.syncSource ?? null,
            priceCalculation: line.syncSource === 'suitelet_2'
              ? 'ORDER_AMOUNT_DIVIDED_BY_QUANTITY'
              : 'UNKNOWN',
            automaticFiscalAnalysis: true,
            taxSource: taxRate !== null ? 'invoice_line' : null,
            fiscalBasis:
              line.priceIncludesTax === true ? 'gross' :
              line.priceIncludesTax === false ? 'net' : 'unknown',
          };

          const issuesBeforePriceCheck = issues.length;

          if (fiscalStatus === 'POSIBLE_COINCIDENCIA_FISCAL') {
            issues.push(
              `${line.itemCode}: posible coincidencia fiscal. Precio OC ${poPrice}, factura ${invoicePrice}, impuesto ${(taxRate! * 100).toFixed(2)}%, precio normalizado ${normalizedPoPrice}. Base fiscal pendiente de verificar.`,
            );
          } else if (
            fiscalStatus !== 'PRECIO_COINCIDENTE_DIRECTO' &&
            fiscalStatus !== 'PRECIO_COINCIDENTE_FISCAL'
          ) {
            issues.push(
              conversion
                ? `${line.itemCode}: precio convertido de factura $${Number(effectiveUnitPrice).toFixed(2)} por ${line.unit || 'unidad'} frente a precio OC $${Number(line.unitPrice).toFixed(2)}.`
                : `Precio unitario de factura (${String(unitPrice)}) distinto al de la OC (${String(line.unitPrice)}).`,
            );
          }

          if (
            commercialWithinTolerance &&
            fiscalStatus !== 'POSIBLE_COINCIDENCIA_FISCAL' &&
            issues.length === issuesBeforePriceCheck + 1
          ) {
            commercialTolerance.priceIssue =
              issues[issuesBeforePriceCheck];
          }

          if (!parseDecimal(amount) || !parseDecimal(quantity) || !parseDecimal(unitPrice) ||
              !decimalProductEquals(quantity, unitPrice, amount)) {
            issues.push('El importe de la partida no coincide exactamente con cantidad por precio unitario.');
          }
          if (codes.length > 1 && new Set(codes).size > 1 && exactCode) {
            issues.push('Los códigos identificados en XML/PDF son distintos.');
          }
          candidates.push({
            order,
            line,
            kind,
            matchedCode: exactCode ? itemCode : approvedMatch?.supplierItemCode || pendingMatch?.supplierItemCode || '',
            descriptionMatch: descriptionMatch || progressiveMatch,
            lineNumberMatch,
            effectiveQuantity,
            effectiveUnitPrice,
            conversionFactor: conversion ? conversion.factor : null,
            fiscalDiagnostic,
            issues,
          });
        }
      }

      const codeCandidates = candidates.filter((candidate) =>
        candidate.kind === 'exact_code' ||
        candidate.kind === 'approved_equivalence' ||
        ((candidate.kind === 'pending_equivalence' || candidate.kind === 'description_only') && candidate.issues.length === 0),
      );
      const fullySupported = codeCandidates.filter((candidate) => candidate.issues.length === 0);
      let chosen = fullySupported.length === 1 ? fullySupported[0] : null;
      if (fullySupported.length > 1) {
        const descriptionMatches = fullySupported.filter((candidate) => candidate.descriptionMatch);
        if (descriptionMatches.length === 1) chosen = descriptionMatches[0];
      }
      if (!chosen && codeCandidates.length === 1) chosen = codeCandidates[0];

      const candidateOrders = [...new Set(candidates.map((candidate) => candidate.order.orderNumber))];
      candidateOrders.forEach((order) => invoiceCandidateOrders.add(order));
      if (!chosen) {
        const diagnosticCandidates = candidates.length === 0
          ? scope.flatMap((order) =>
            order.lines.map((line) => {
              const matchedCriteria: string[] = [];
              const contradictions: string[] = [];
              const poColors = extractColors(line.description);
              const invColors = [...new Set(descriptions.flatMap(extractColors))];
              let colorDelta = 0;
              if (poColors.length && invColors.length) {
                if (invColors.some((c) => poColors.includes(c))) {
                  matchedCriteria.push(`color (${invColors.join('/')})`);
                  colorDelta = 3;
                } else {
                  contradictions.push(`color (${invColors.join('/')} vs ${poColors.join('/')})`);
                  colorDelta = -3;
                }
              }
              const poFamilies = extractProductFamilies(line.description);
              const invFamilies = [...new Set(descriptions.flatMap(extractProductFamilies))];
              if (poFamilies.length && invFamilies.length) {
                if (invFamilies.some((f) => poFamilies.includes(f))) matchedCriteria.push(`tipo (${invFamilies.join('/')})`);
                else contradictions.push(`tipo de producto (${invFamilies.join('/')} vs ${poFamilies.join('/')})`);
              }
              if (invoiceLine.unit && line.unit && normalizeUnit(invoiceLine.unit) === normalizeUnit(line.unit)) {
                matchedCriteria.push(`unidad (${line.unit})`);
              }
              if (parseDecimal(invoiceLine.quantity) && decimalAtMost(invoiceLine.quantity, line.availableQuantity)) {
                matchedCriteria.push(`saldo disponible (${String(line.availableQuantity)})`);
              }
              return {
                orderNumber: order.orderNumber,
                lineId: line.lineId,
                itemCode: line.itemCode,
                description: line.description,
                matchedCriteria,
                contradictions,
                score: matchedCriteria.length - contradictions.length + colorDelta,
              };
            }),
          )
            .filter((c) => c.matchedCriteria.length > 0)
            .sort((a, b) => b.score - a.score)
            .slice(0, 3)
          : [];
        const descriptionCandidates = candidates.filter((candidate) => candidate.kind === 'description_only');
        const lineMatchedCandidates = descriptionCandidates.filter((candidate) => candidate.lineNumberMatch);
        const singleDescriptionCandidate =
          descriptionCandidates.length === 1
            ? descriptionCandidates[0]
            : lineMatchedCandidates.length === 1
              ? lineMatchedCandidates[0]
              : null;
        const candidateForProposal = singleDescriptionCandidate
          || (candidates.length === 1 && candidates[0].kind === 'pending_equivalence' ? candidates[0] : null);
        if (candidateForProposal) {
          const supplierCode = codes[0] || normalizeCode(invoiceLine.pdfCode || invoiceLine.xmlCode || invoiceLine.code);
          const ganonCode = normalizeCode(candidateForProposal.line.itemCode);
          if (supplierCode && ganonCode && supplierCode !== ganonCode) {
            const alreadyProposed = proposedEquivalences.some(
              (p) => normalizeCode(p.supplierItemCode) === supplierCode && normalizeCode(p.ganonItemCode) === ganonCode,
            );
            if (!alreadyProposed) {
              const conv = resolveUnitConversion({
                invoiceUnit: invoiceLine.unit,
                poUnit: candidateForProposal.line.unit,
                equivalence: null,
                invoiceDescriptions: descriptions,
                poDescription: candidateForProposal.line.description,
              });
              const needsFactorBackfill = candidateForProposal.kind === 'pending_equivalence'
                ? Boolean(conv && conv.factor > 0)
                : true;
              if (needsFactorBackfill) {
                proposedEquivalences.push({
                  supplierItemCode: supplierCode,
                  ganonItemCode: ganonCode,
                  supplierUnit: invoiceLine.unit || null,
                  ganonUnit: candidateForProposal.line.unit || null,
                  unitConversionFactor: conv ? conv.factor : null,
                  reason: candidateForProposal.kind === 'pending_equivalence'
                    ? 'Actualización de factor de conversión para equivalencia pendiente'
                    : 'Coincidencia única por descripción y atributos dentro de OC reservada',
                });
              }
            }
          }
        }
        const reason = candidates.length === 0
          ? diagnosticCandidates.length > 0
            ? `No se encontró una partida candidata confirmada para "${invoiceLine.code || invoiceLine.description || 'sin código ni descripción'}". Mejor candidato: ${diagnosticCandidates[0].itemCode} (coincide: ${diagnosticCandidates[0].matchedCriteria.join(', ')}${diagnosticCandidates[0].contradictions.length ? `; diferencias: ${diagnosticCandidates[0].contradictions.join(', ')}` : ''}).`
            : `No se encontró una partida candidata para "${invoiceLine.code || invoiceLine.description || 'sin código ni descripción'}".`
          : codeCandidates.length > 1
            ? 'La partida tiene varias coincidencias posibles.'
            : candidates.some((candidate) => candidate.issues.length > 0)
              ? candidates.flatMap((candidate) => candidate.issues)[0]
              : 'La evidencia de artículo no es suficiente para asignar la partida.';
        invoiceIssues.push(reason);
        unmatchedLines.push({
          invoiceLine,
          candidateOrders,
          candidateLineIds: candidates.map((candidate) => candidate.line.lineId),
          evidence: candidates.map((candidate) => candidate.kind),
          diagnosticCandidates,
          reason,
        });
        differences.push(...candidates.flatMap((candidate) => candidate.issues.map((message) => ({
          lineId: candidate.line.lineId,
          orderNumber: candidate.order.orderNumber,
          message,
        }))));
        continue;
      }

      invoiceIdentifiedOrders.add(chosen.order.orderNumber);
      invoiceMethods.add(chosen.kind);
      evidence.push(
        chosen.kind === 'exact_code'
          ? `Código de artículo coincidente (${chosen.matchedCode}).`
          : chosen.kind === 'approved_equivalence'
            ? `Equivalencia aprobada ${chosen.matchedCode} → ${chosen.line.itemCode}.`
            : 'Código de artículo coincidente.',
      );
      if (chosen.descriptionMatch) evidence.push('Descripción XML/PDF coincidente como evidencia complementaria.');
      if (sourceOrderMatches.length === 1) {
        const source = evidenceOrderNumber;
        evidence.push(
          normalizePurchaseOrderNumber(source) === normalizePurchaseOrderNumber(chosen.order.orderNumber)
            ? source === chosen.order.orderNumber
              ? `OC exacta ${source}.`
              : `OC normalizada ${source} → ${chosen.order.orderNumber}.`
            : `OC reservada ${chosen.order.orderNumber} identificada por las partidas.`,
        );
        invoiceMethods.add(
          source === chosen.order.orderNumber ? 'exact_reserved_order_number' : 'normalized_reserved_order_number',
        );
      } else {
        evidence.push('OC identificada por código de artículo y datos comerciales dentro de las OCs reservadas.');
      }

      if (chosen.issues.length) {
        invoiceIssues.push(...chosen.issues);
        differences.push(...chosen.issues.map((message) => ({
          lineId: chosen.line.lineId,
          orderNumber: chosen.order.orderNumber,
          message,
        })));
      }
      const cumulative = addDecimals(
        totalByLine.get(chosen.line.lineId) || { numerator: 0n, denominator: 1n },
        parseDecimal(chosen.effectiveQuantity) || { numerator: 0n, denominator: 1n },
      );
      totalByLine.set(chosen.line.lineId, cumulative);
      const current = documentedLinesByOrder[chosen.order.orderNumber] || [];
      let documented = current.find((entry) => entry.lineId === chosen?.line.lineId);
      if (!documented) {
        documented = {
          lineId: chosen.line.lineId,
          itemName: chosen.line.itemCode,
          unit: chosen.line.unit,
          documentedQty: '0',
          invoices: [],
        };
        current.push(documented);
        documentedLinesByOrder[chosen.order.orderNumber] = current;
      }
      documented.documentedQty = decimalFractionToString(cumulative);
      (documented.invoices as Array<Record<string, string>>).push({
        uuid: invoice.uuid,
        folio: invoice.number,
        fileName: invoiceLine.fileName,
      });
      matchedLines.push({
        invoiceLine,
        orderNumber: chosen.order.orderNumber,
        lineId: chosen.line.lineId,
        itemCode: chosen.line.itemCode,
        quantity: invoiceLine.quantity,
        unit: invoiceLine.unit,
        unitPrice: invoiceLine.unitPrice,
        amount: invoiceLine.amount,
        availableQuantity: chosen.line.availableQuantity,
        matchMethod: chosen.kind,
        evidence: [
          chosen.kind,
          ...(chosen.descriptionMatch ? ['description_support'] : []),
        ],
        differences: chosen.issues,
        fiscalDiagnostic: chosen.fiscalDiagnostic,
      });
    }

    if (!parseDecimal(invoice.subtotal)) {
      invoiceIssues.push('El subtotal de la factura no está disponible para validación.');
    } else if (invoiceAmountValues.length !== invoice.lines.length) {
      invoiceIssues.push('No se puede comprobar el subtotal porque faltan importes de partidas.');
    } else {
      if (!decimalSumEquals(invoiceAmountValues, invoice.subtotal)) {
        const sumAsNumber = invoiceAmountValues.reduce<number>(
          (sum, value) => sum + Number(value),
          0,
        );
        invoiceIssues.push('El subtotal no coincide exactamente con la suma de las partidas.');
        differences.push({
          field: 'subtotal',
          invoiceValue: invoice.subtotal,
          lineAmountsTotal: sumAsNumber,
        });
      }
    }

    for (const [orderKey, orderLines] of Object.entries(documentedLinesByOrder)) {
      for (const documented of orderLines) {
        const order = params.reservedOrders.find((candidate) => candidate.orderNumber === orderKey);
        const line = order?.lines.find((candidate) => candidate.lineId === documented.lineId);
        if (line && !decimalFractionAtMost(
          totalByLine.get(line.lineId) || { numerator: 0n, denominator: 1n },
          line.availableQuantity,
        )) {
          invoiceIssues.push(
            `Cantidad total facturada (${scalarText(documented.documentedQty)}) supera el saldo disponible (${scalarText(line.availableQuantity)}) en OC ${orderKey}.`,
          );
        }
      }
    }

    invoiceIssues.push(...invoiceOrderNumbers.flatMap((orderNumber) => {
      const matches = matchedInvoiceOrders.get(orderNumber) || [];
      return matches.length > 1
        ? [`La OC ${orderNumber} tiene más de una coincidencia reservada.`]
        : [];
    }));
    hasReviewIssue ||= invoiceIssues.length > 0;
    inconsistencies.push(...invoiceIssues);
    const identifiedOrders = [...invoiceIdentifiedOrders];
    identifiedOrders.forEach((order) => identifiedOrderNumbers.add(order));
    matchResults.push({
      uuid: invoice.uuid,
      number: invoice.number,
      supplierRfc: invoice.supplierRfc,
      receiverRfc: invoice.receiverRfc,
      subtotal: invoice.subtotal,
      total: invoice.total,
      currency: invoice.currency ?? null,
      rfcValidated: true,
      candidateOrders: [...invoiceCandidateOrders],
      identifiedOrders,
      identifiedOrderNumber: identifiedOrders.length === 1 ? identifiedOrders[0] : null,
      matchMethod: invoiceMethods.size === 1 ? [...invoiceMethods][0] :
        invoiceMethods.size > 1 ? 'mixed_evidence' : null,
      evidence: [...new Set(evidence)],
      matchedLines,
      unmatchedLines,
      availableQuantities: matchedLines.map((line) => ({
        orderNumber: line.orderNumber,
        lineId: line.lineId,
        availableQuantity: line.availableQuantity,
      })),
      differences,
      inconsistencies: [...new Set(invoiceIssues)],
      reviewReason: invoiceIssues.length ? [...new Set(invoiceIssues)].join(' ') : null,
      status: invoiceIssues.length ? 'review_required' : 'validated',
    });
  }

  let status: MatchStatus = hasReviewIssue ? 'review_required' : 'validated';
  let confirmedOrders = status === 'validated'
    ? params.reservedOrders
      .filter((order) => identifiedOrderNumbers.has(order.orderNumber))
      .map((order) => order.orderNumber)
    : [];
  if (status === 'validated' && !confirmedOrders.length) {
    status = 'review_required';
    inconsistencies.push('Ninguna OC reservada tiene partidas aprobadas para confirmar.');
  }

  if (status !== 'validated') confirmedOrders = [];
  const releasedOrders = status === 'validated'
    ? params.reservedOrders
      .filter((order) => !identifiedOrderNumbers.has(order.orderNumber))
      .map((order) => order.orderNumber)
    : [];
  // GANON COMMERCIAL REVIEW CANDIDATE

  const permittedPriceIssues = new Set<string>();
  let affectedLines = 0;
  let accumulatedDifference = 0;

  const configuredMaxAmount = Number(
    process.env.GANON_PRICE_TOLERANCE_MAX_AMOUNT ?? '0'
  );

  const validMaxAmount =
    Number.isFinite(configuredMaxAmount) &&
    configuredMaxAmount > 0;

  const toleranceEnabled =
    process.env.GANON_PRICE_TOLERANCE_ENABLED === 'true';

  const invoiceDifferenceTotals: Array<{
    uuid: string;
    number: string;
    currency: string;
    difference: number;
    withinLimit: boolean;
  }> = [];
  let commercialCandidate = true;

  const asRecords = (value: unknown): Array<Record<string, unknown>> =>
    Array.isArray(value) ? value : [];

  for (const invoice of matchResults) {
    let invoiceAccumulatedDifference = 0;

    const matched = asRecords(invoice.matchedLines);
    const unmatched = asRecords(invoice.unmatchedLines);

    if (
      invoice.rfcValidated !== true ||
      !matched.length ||
      unmatched.length
    ) {
      commercialCandidate = false;
    }

    for (const line of matched) {
      const fiscal = line.fiscalDiagnostic as
        Record<string, unknown> | undefined;

      const tolerance = fiscal?.commercialTolerance as
        Record<string, unknown> | undefined;

      const lineIssues = Array.isArray(line.differences)
        ? line.differences.map(String)
        : [];

      if (
        !['exact_code', 'approved_equivalence']
          .includes(String(line.matchMethod))
      ) {
        commercialCandidate = false;
      }

      if (tolerance?.currencyVerified !== true) {
        commercialCandidate = false;
      }

      if (!lineIssues.length) continue;

      const priceIssue = String(tolerance?.priceIssue || '');
      const difference = Number(tolerance?.amountDifference);

      if (
        tolerance?.basisVerified !== true ||
        tolerance?.withinTolerance !== true ||
        !priceIssue ||
        lineIssues.length !== 1 ||
        lineIssues[0] !== priceIssue ||
        !Number.isFinite(difference) ||
        difference <= 0
      ) {
        commercialCandidate = false;
        continue;
      }

      permittedPriceIssues.add(priceIssue);
      affectedLines++;
      accumulatedDifference += difference;
      invoiceAccumulatedDifference += difference;
    }

    const withinLimit =
      validMaxAmount &&
      Number.isFinite(invoiceAccumulatedDifference) &&
      invoiceAccumulatedDifference <= configuredMaxAmount;

    invoiceDifferenceTotals.push({
      uuid: String(invoice.uuid || ''),
      number: String(invoice.number || ''),
      currency: String(invoice.currency || ''),
      difference: invoiceAccumulatedDifference,
      withinLimit,
    });

    if (!withinLimit) {
      commercialCandidate = false;
    }
  }

  const onlyPriceDifferences =
    inconsistencies.length > 0 &&
    inconsistencies.every(message =>
      permittedPriceIssues.has(String(message))
    );

  // GANON COMMERCIAL ACCEPTANCE SNAPSHOT

  const commercialAcceptanceSnapshot = {
    reservedOrders: params.reservedOrders,
    invoices: params.invoices,
    matchedInvoices: matchResults,
    documentedLinesByOrder,
    inconsistencies: [...new Set(inconsistencies)],
    invoiceDifferenceTotals,
    accumulatedDifference,
    maxAmount: configuredMaxAmount,
    tolerancePct: Number(
      process.env.GANON_PRICE_TOLERANCE_PCT ?? '0.5'
    ),
    currency:
      process.env.GANON_PRICE_TOLERANCE_CURRENCY ?? 'MXN',
  };

  const commercialAnalysisHash = createHash('sha256')
    .update(JSON.stringify(commercialAcceptanceSnapshot))
    .digest('hex');

  // GANON TEMPORARY DOCUMENT REVIEW

  const temporaryReviewEnabled =
    process.env.NODE_ENV !== 'production' &&
    process.env.GANON_DOCUMENT_REVIEW_TEST_MODE === 'true';

  const temporaryReviewCandidate =
    temporaryReviewEnabled &&
    status === 'review_required' &&
    documentValidationStatus === 'validated' &&
    inconsistencies.length > 0 &&
    proposedEquivalences.length === 0 &&
    matchResults.length > 0 &&
    matchResults.every(invoice =>
      invoice.rfcValidated === true &&
      Array.isArray(invoice.matchedLines) &&
      invoice.matchedLines.length > 0 &&
      Array.isArray(invoice.unmatchedLines) &&
      invoice.unmatchedLines.length === 0
    ) &&
    params.reservedOrders.every(order =>
      identifiedOrderNumbers.has(order.orderNumber)
    );

  // GANON MANUAL REVIEW CANDIDATE

  const manualReviewEnabled =
    process.env.GANON_MANUAL_REVIEW_CONFIRMATION_ENABLED === 'true';

  const reservedManualOrders = new Set(
    params.reservedOrders.map(order => order.orderNumber)
  );

  const getManualOrderNumber = (line: unknown): string => {
    if (
      typeof line === 'object' &&
      line !== null &&
      'orderNumber' in line &&
      typeof line.orderNumber === 'string'
    ) {
      return line.orderNumber;
    }

    return '';
  };

  const getPendingManualOrder = (line: unknown): string => {
    if (typeof line !== 'object' || line === null) {
      return '';
    }

    const record = line as Record<string, unknown>;

    if (
      !Array.isArray(record.candidateOrders) ||
      record.candidateOrders.length !== 1 ||
      !Array.isArray(record.candidateLineIds) ||
      record.candidateLineIds.length !== 1 ||
      typeof record.candidateLineIds[0] !== 'string' ||
      !record.candidateLineIds[0].trim() ||
      !Array.isArray(record.evidence) ||
      !record.evidence.includes('pending_equivalence')
    ) {
      return '';
    }

    const order = record.candidateOrders[0];
    const invoiceOrder = getManualOrderNumber(record.invoiceLine);

    if (
      typeof order !== 'string' ||
      !invoiceOrder ||
      normalizePurchaseOrderNumber(order) !==
        normalizePurchaseOrderNumber(invoiceOrder)
    ) {
      return '';
    }

    const reservedMatches = [...reservedManualOrders].filter(
      reserved =>
        normalizePurchaseOrderNumber(reserved) ===
        normalizePurchaseOrderNumber(order)
    );

    return reservedMatches.length === 1
      ? reservedMatches[0]
      : '';
  };

  const manualInvoiceOrders = matchResults.map(invoice => {
    const matched = Array.isArray(invoice.matchedLines)
      ? invoice.matchedLines.map(getManualOrderNumber)
      : [];

    const pending = Array.isArray(invoice.unmatchedLines)
      ? invoice.unmatchedLines.map(getPendingManualOrder)
      : [];

    const orders = [...matched, ...pending];

    return {
      valid:
        invoice.rfcValidated === true &&
        Array.isArray(invoice.matchedLines) &&
        Array.isArray(invoice.unmatchedLines) &&
        orders.length > 0 &&
        orders.every(order => reservedManualOrders.has(order)),
      orders,
    };
  });

  const manualMatchedOrders = new Set<string>(
    manualInvoiceOrders.flatMap(invoice =>
      invoice.valid ? invoice.orders : []
    )
  );

  const manualEligibleOrders = [...manualMatchedOrders];

  const manualReviewCandidate =
    manualReviewEnabled &&
    status === 'review_required' &&
    documentValidationStatus === 'validated' &&
    inconsistencies.length > 0 &&
    manualInvoiceOrders.length > 0 &&
    manualInvoiceOrders.every(invoice => invoice.valid) &&
    reservedManualOrders.size > 0 &&
    [...reservedManualOrders].every(order =>
      manualMatchedOrders.has(order)
    );

  const commercialReview = {
    manualReviewEnabled,
    manualReviewCandidate,
    manualCanConfirm: false,
    manualEligibleOrders,
    temporaryReviewEnabled,
    temporaryReviewCandidate,
    analysisHash: commercialAnalysisHash,
    eligibleOrders: [...identifiedOrderNumbers],
    eligibleDocumentedLines: documentedLinesByOrder,
    toleranceEnabled,
    maxAmount: validMaxAmount ? configuredMaxAmount : null,
    currency: process.env.GANON_PRICE_TOLERANCE_CURRENCY ?? 'MXN',
    invoiceDifferenceTotals,
    candidate:
      commercialCandidate &&
      status === 'review_required' &&
      documentValidationStatus === 'validated' &&
      affectedLines > 0 &&
      onlyPriceDifferences &&
      proposedEquivalences.length === 0 &&
      params.reservedOrders.every(order =>
        identifiedOrderNumbers.has(order.orderNumber)
      ),

    affectedLines,
    accumulatedDifference: Number(
      accumulatedDifference.toFixed(8)
    ),

    // La autorizacion se realizara en el servicio de citas.
    canConfirm: false,
  };

  return {
    commercialReview,
    status,
    documentValidationStatus,
    supplierRfcValidated: true,
    reservedOrderNumbers: params.reservedOrders.map((order) => order.orderNumber),
    candidateOrders: [...new Set(matchResults.flatMap((invoice) => invoice.candidateOrders as string[]))],
    identifiedOrders: [...identifiedOrderNumbers],
    confirmedOrders,
    releasedOrders,
    documentedLinesByOrder: status === 'validated' ? documentedLinesByOrder : {},
    invoices: matchResults,
    inconsistencies: [...new Set(inconsistencies)],
    reviewReason: status === 'validated' ? null : [...new Set(inconsistencies)].join(' '),
    proposedEquivalences,
  };
}
