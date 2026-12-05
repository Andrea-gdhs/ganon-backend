export type MatchStatus = 'validated' | 'review_required' | 'blocked';

export interface InvoiceMatchLine {
  orderNumber: string;
  lineId: string;
  itemCode: string;
  description: string;
  unit: string;
  unitPrice: string | number | null;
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
  invoiceUuid: string;
  invoiceNumber: string;
  fileName: string;
  lineNumber?: string | number;
  unitKey?: string;
}

export interface InvoiceAnalysis {
  uuid: string;
  number: string;
  supplierRfc: string;
  supplierName?: string;
  receiverRfc: string;
  orderNumbers: string[];
  subtotal: string | number | null;
  total: string | number | null;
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

function normalizeDescription(value: unknown): string {
  return scalarText(value)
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
          if (!exactCode && !approvedMatch && !pendingMatch && !descriptionMatch) continue;

          const kind = exactCode
            ? 'exact_code'
            : approvedMatch
              ? 'approved_equivalence'
              : pendingMatch
                ? 'pending_equivalence'
                : 'description_only';
          const issues: string[] = [];
          const quantity = invoiceLine.quantity;
          const unitPrice = invoiceLine.unitPrice;
          const amount = invoiceLine.amount;
          const available = line.availableQuantity;
          if (!parseDecimal(quantity) || !decimalAtMost(quantity, available) || Number(quantity) <= 0) {
            issues.push(`Cantidad ${String(quantity)} supera el saldo disponible o no es válida.`);
          }
          if (!invoiceLine.unit || !line.unit ||
              normalizeUnit(invoiceLine.unit) !== normalizeUnit(line.unit)) {
            issues.push(`Unidad incompatible: factura "${invoiceLine.unit || 'sin unidad'}" vs OC "${line.unit || 'sin unidad'}".`);
          }
          if (!parseDecimal(unitPrice) || !parseDecimal(line.unitPrice) ||
              !decimalEquals(unitPrice, line.unitPrice)) {
            issues.push(`Precio unitario de factura (${String(unitPrice)}) distinto al de la OC (${String(line.unitPrice)}).`);
          }
          if (!parseDecimal(amount) || !parseDecimal(quantity) || !parseDecimal(unitPrice) ||
              !decimalProductEquals(quantity, unitPrice, amount)) {
            issues.push('El importe de la partida no coincide exactamente con cantidad por precio unitario.');
          } else if (parseDecimal(line.unitPrice) &&
              !decimalProductEquals(quantity, line.unitPrice, amount)) {
            issues.push('El importe de la partida no coincide exactamente con cantidad por precio unitario de la OC.');
          }
          if (codes.length > 1 && new Set(codes).size > 1) {
            issues.push('Los códigos identificados en XML/PDF son distintos.');
          }
          candidates.push({
            order,
            line,
            kind,
            matchedCode: exactCode ? itemCode : approvedMatch?.supplierItemCode || pendingMatch?.supplierItemCode || '',
            descriptionMatch,
            issues,
          });
        }
      }

      const codeCandidates = candidates.filter((candidate) =>
        candidate.kind === 'exact_code' || candidate.kind === 'approved_equivalence',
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
        const reason = candidates.length === 0
          ? `No se encontró una partida candidata para "${invoiceLine.code || invoiceLine.description || 'sin código ni descripción'}".`
          : codeCandidates.length > 1
            ? 'La partida tiene varias coincidencias posibles.'
            : candidates.every((candidate) => candidate.kind === 'pending_equivalence')
              ? 'La equivalencia encontrada está pendiente de aprobación.'
              : 'La evidencia de artículo no es suficiente para asignar la partida.';
        invoiceIssues.push(reason);
        unmatchedLines.push({
          invoiceLine,
          candidateOrders,
          candidateLineIds: candidates.map((candidate) => candidate.line.lineId),
          evidence: candidates.map((candidate) => candidate.kind),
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
        parseDecimal(invoiceLine.quantity) || { numerator: 0n, denominator: 1n },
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
      });
      if (invoiceLine.amount !== null && invoiceLine.amount !== undefined) {
        invoiceAmountValues.push(invoiceLine.amount);
      }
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
  return {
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
  };
}
