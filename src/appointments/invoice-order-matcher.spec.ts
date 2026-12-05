import {
  compareInvoiceAnalyses,
  InvoiceAnalysis,
  InvoiceMatchEquivalence,
  InvoiceMatchOrder,
  normalizePurchaseOrderNumber,
} from './invoice-order-matcher';

const supplierRfc = 'FLE001113KC9';

function order(
  orderNumber = 'GDH34319',
  options: Partial<InvoiceMatchOrder['lines'][number]> = {},
): InvoiceMatchOrder {
  return {
    orderNumber,
    lines: [{
      orderNumber,
      lineId: 'line-1',
      itemCode: 'GANON-100',
      description: 'Cable de cobre',
      unit: 'PZA',
      unitPrice: '10.00',
      quantityOrdered: '100',
      physicalDelivered: '0',
      committedQuantity: '0',
      availableQuantity: '100',
      ...options,
    }],
  };
}

function invoice(options: Partial<InvoiceAnalysis> = {}): InvoiceAnalysis {
  return {
    uuid: 'uuid-1',
    number: 'FA144579',
    supplierRfc,
    receiverRfc: 'GNO120101AA1',
    orderNumbers: [],
    subtotal: '20.00',
    total: '23.20',
    lines: [{
      orderNumber: '',
      code: 'GANON-100',
      xmlCode: 'GANON-100',
      pdfCode: '',
      description: 'Cable de cobre',
      xmlDescription: 'Cable de cobre',
      pdfDescription: '',
      quantity: '2',
      unit: 'PZA',
      unitPrice: '10.00',
      amount: '20.00',
      invoiceUuid: 'uuid-1',
      invoiceNumber: 'FA144579',
      fileName: 'factura.xml',
    }],
    ...options,
  };
}

function compare(params: {
  invoices?: InvoiceAnalysis[];
  orders?: InvoiceMatchOrder[];
  equivalences?: InvoiceMatchEquivalence[];
  supplier?: string | null;
  duplicates?: string[];
}) {
  return compareInvoiceAnalyses({
    expectedSupplierRfc: params.supplier === undefined ? supplierRfc : params.supplier,
    reservedOrders: params.orders || [order()],
    invoices: params.invoices || [invoice()],
    equivalences: params.equivalences || [],
    duplicateInvoiceIdentities: params.duplicates,
  });
}

describe('compareInvoiceAnalyses', () => {
  it('normalizes OC prefixes and separators without changing the reserved value', () => {
    expect(normalizePurchaseOrderNumber('OC-GDH 34-319')).toBe('GDH34319');
    const result = compare({
      invoices: [invoice({ orderNumbers: ['OCGDH34319'] })],
    });
    expect(result.status).toBe('validated');
    expect(result.reservedOrderNumbers).toEqual(['GDH34319']);
    expect(result.confirmedOrders).toEqual(['GDH34319']);
  });

  it('identifies an invoice without an OC from RFC and matching commercial line evidence', () => {
    const result = compare({ invoices: [invoice()] });
    expect(result.status).toBe('validated');
    expect(result.invoices[0]).toMatchObject({
      rfcValidated: true,
      identifiedOrderNumber: 'GDH34319',
    });
    expect(result.invoices[0].matchMethod).toBe('exact_code');
  });

  it('confirms backed OCs and releases reserved OCs absent from otherwise valid documents', () => {
    const data = invoice({
      lines: [{
        ...invoice().lines[0],
        orderNumber: 'OCGDH34319',
      }],
    });
    const result = compare({
      invoices: [data],
      orders: [
        order(),
        order('GDH34320', {
          lineId: 'line-2',
          itemCode: 'GANON-200',
          description: 'Otro producto',
        }),
      ],
    });
    expect(result.status).toBe('validated');
    expect(result.confirmedOrders).toEqual(['GDH34319']);
    expect(result.releasedOrders).toEqual(['GDH34320']);
  });

  it('uses the PDF code as evidence when the XML code differs, but requires review', () => {
    const data = invoice();
    data.lines[0].xmlCode = 'XML-OTHER';
    data.lines[0].pdfCode = 'GANON-100';
    const result = compare({ invoices: [data] });
    expect(result.status).toBe('review_required');
    expect(result.invoices[0].identifiedOrderNumber).toBe('GDH34319');
    expect(result.invoices[0].differences).toEqual(
      expect.arrayContaining([expect.objectContaining({ message: 'Los códigos identificados en XML/PDF son distintos.' })]),
    );
  });

  it('accepts a previously approved supplier item-code equivalence', () => {
    const result = compare({
      invoices: [invoice({
        lines: [ {
          ...invoice().lines[0],
          code: 'FLEX-100',
          xmlCode: 'FLEX-100',
        }],
      })],
      equivalences: [{
        supplierItemCode: 'FLEX-100',
        ganonItemCode: 'GANON-100',
        status: 'approved',
      }],
    });
    expect(result.status).toBe('validated');
    expect(result.invoices[0].matchMethod).toBe('approved_equivalence');
  });

  it('does not use a pending equivalence to validate a line', () => {
    const result = compare({
      invoices: [invoice({
        lines: [{
          ...invoice().lines[0],
          code: 'FLEX-100',
          xmlCode: 'FLEX-100',
        }],
      })],
      equivalences: [{
        supplierItemCode: 'FLEX-100',
        ganonItemCode: 'GANON-100',
        status: 'pending',
      }],
    });
    expect(result.status).toBe('review_required');
    expect(result.confirmedOrders).toEqual([]);
    expect(result.invoices[0].reviewReason).toContain('pendiente de aprobación');
  });

  it('blocks invoices whose issuer RFC does not match the appointment supplier', () => {
    const result = compare({
      invoices: [invoice({ supplierRfc: 'AAA010101AAA' })],
    });
    expect(result.status).toBe('blocked');
    expect(result.confirmedOrders).toEqual([]);
    expect(result.reviewReason).toContain('RFC');
  });

  it('sends multiple equally supported reserved OCs to manual review', () => {
    const result = compare({
      orders: [order('GDH34319'), order('GDH34320', { lineId: 'line-2' })],
    });
    expect(result.status).toBe('review_required');
    expect(result.confirmedOrders).toEqual([]);
    expect(result.invoices[0].candidateOrders).toEqual(['GDH34319', 'GDH34320']);
  });

  it('rejects quantities above the available balance', () => {
    const data = invoice();
    data.lines[0].quantity = '101';
    data.lines[0].amount = '1010';
    data.subtotal = '1010';
    const result = compare({ invoices: [data], orders: [order('GDH34319', { availableQuantity: '100' })] });
    expect(result.status).toBe('review_required');
    expect(result.confirmedOrders).toEqual([]);
    expect(result.invoices[0].reviewReason).toContain('saldo disponible');
  });

  it('sends an incompatible unit to review', () => {
    const data = invoice();
    data.lines[0].unit = 'KG';
    const result = compare({ invoices: [data] });
    expect(result.status).toBe('review_required');
    expect(result.invoices[0].reviewReason).toContain('Unidad incompatible');
  });

  it('sends a unit-price mismatch to review without inventing a tolerance', () => {
    const data = invoice();
    data.lines[0].unitPrice = '10.01';
    data.lines[0].amount = '20.02';
    data.subtotal = '20.02';
    const result = compare({ invoices: [data] });
    expect(result.status).toBe('review_required');
    expect(result.invoices[0].reviewReason).toContain('Precio unitario');
  });

  it('sends a line amount inconsistent with quantity times unit price to review', () => {
    const data = invoice();
    data.lines[0].amount = '19.99';
    data.subtotal = '19.99';
    const result = compare({ invoices: [data] });
    expect(result.status).toBe('review_required');
    expect(result.invoices[0].reviewReason).toContain('importe de la partida');
  });

  it('blocks duplicate invoices by UUID or folio', () => {
    const result = compare({
      invoices: [invoice(), invoice({ number: 'FA144580' })],
    });
    expect(result.status).toBe('blocked');
    expect(result.confirmedOrders).toEqual([]);
    expect(result.reviewReason).toContain('duplicada');
  });

  it('never matches an order number that is not reserved in the appointment', () => {
    const result = compare({
      invoices: [invoice({ orderNumbers: ['OTHER-ORDER'] })],
    });
    expect(result.status).toBe('review_required');
    expect(result.confirmedOrders).toEqual([]);
    expect(result.invoices[0].inconsistencies.join(' ')).toContain('no pertenece');
  });

  it('sends a description-only or insufficient-evidence match to review', () => {
    const data = invoice();
    data.lines[0].code = '';
    data.lines[0].xmlCode = '';
    data.lines[0].description = 'Cable de cobre';
    const result = compare({ invoices: [data] });
    expect(result.status).toBe('review_required');
    expect(result.confirmedOrders).toEqual([]);
    expect(result.invoices[0].reviewReason).toContain('evidencia');
  });
});
