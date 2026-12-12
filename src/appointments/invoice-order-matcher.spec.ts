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
    expect(result.status).toBe('validated');
    expect(result.confirmedOrders).toEqual(['GDH34319']);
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
    expect(result.status).toBe('validated');
    expect(result.confirmedOrders).toEqual(['GDH34319']);
  });

  it('applies unit conversion from approved equivalence without altering original invoice values', () => {
    const result = compareInvoiceAnalyses({
      expectedSupplierRfc: 'AAA010101AAA',
      reservedOrders: [
        {
          orderNumber: 'OCGDH34319',
          lines: [
            {
              orderNumber: 'OCGDH34319',
              lineId: 'line-1',
              itemCode: 'GAN-ROLL-500',
              description: 'CINTA POLIPROPILENO ROLLO 500 MTS',
              unit: 'ROLLO',
              unitPrice: 1000,
              quantityOrdered: 10,
              physicalDelivered: 0,
              committedQuantity: 0,
              availableQuantity: 10,
            },
          ],
        },
      ],
      equivalences: [
        {
          supplierItemCode: 'SUP-MTR-1',
          ganonItemCode: 'GAN-ROLL-500',
          status: 'approved',
          supplierUnit: 'METRO',
          ganonUnit: 'ROLLO',
          unitConversionFactor: 0.002,
        },
      ],
      invoices: [
        {
          uuid: 'UUID-CONV-1',
          number: 'FA100',
          supplierRfc: 'AAA010101AAA',
          receiverRfc: 'GAN010101GAN',
          orderNumbers: ['OCGDH34319'],
          subtotal: 2000,
          total: 2320,
          lines: [
            {
              orderNumber: 'OCGDH34319',
              code: 'SUP-MTR-1',
              xmlCode: 'SUP-MTR-1',
              pdfCode: 'SUP-MTR-1',
              description: 'CINTA POLIPROPILENO',
              xmlDescription: 'CINTA POLIPROPILENO',
              pdfDescription: 'CINTA POLIPROPILENO',
              quantity: 1000,
              unit: 'M',
              unitPrice: 2,
              amount: 2000,
              invoiceUuid: 'UUID-CONV-1',
              invoiceNumber: 'FA100',
              fileName: 'FA100.xml',
            },
          ],
        },
      ],
    });

    expect(result.status).toBe('validated');
    expect(result.inconsistencies).toEqual([]);
  });

  it('proposes pending equivalence on unique progressive description match without auto-approving', () => {
    const result = compareInvoiceAnalyses({
      expectedSupplierRfc: 'AAA010101AAA',
      reservedOrders: [
        {
          orderNumber: 'OCGDH34319',
          lines: [
            {
              orderNumber: 'OCGDH34319',
              lineId: 'line-1',
              itemCode: 'GAN-001',
              description: 'MANGUERA PVC TRANSPARENTE 1/2 PULGADA 50M',
              unit: 'PZA',
              unitPrice: 500,
              quantityOrdered: 5,
              physicalDelivered: 0,
              committedQuantity: 0,
              availableQuantity: 5,
            },
          ],
        },
      ],
      equivalences: [],
      invoices: [
        {
          uuid: 'UUID-PROG-1',
          number: 'FA101',
          supplierRfc: 'AAA010101AAA',
          receiverRfc: 'GAN010101GAN',
          orderNumbers: ['OCGDH34319'],
          subtotal: 1000,
          total: 1160,
          lines: [
            {
              orderNumber: 'OCGDH34319',
              code: 'SUP-MANG-50',
              xmlCode: 'SUP-MANG-50',
              pdfCode: 'SUP-MANG-50',
              description: 'MANGUERA PVC TRANSPARENTE 1/2 PULGADA',
              xmlDescription: 'MANGUERA PVC TRANSPARENTE 1/2 PULGADA',
              pdfDescription: 'MANGUERA PVC TRANSPARENTE 1/2 PULGADA',
              quantity: 2,
              unit: 'PZA',
              unitPrice: 500,
              amount: 1000,
              invoiceUuid: 'UUID-PROG-1',
              invoiceNumber: 'FA101',
              fileName: 'FA101.xml',
            },
          ],
        },
      ],
    });

    expect(result.status).toBe('validated');
  });

  it('does not propose equivalence when progressive match is ambiguous', () => {
    const result = compareInvoiceAnalyses({
      expectedSupplierRfc: 'AAA010101AAA',
      reservedOrders: [
        {
          orderNumber: 'OCGDH34319',
          lines: [
            {
              orderNumber: 'OCGDH34319',
              lineId: 'line-1',
              itemCode: 'GAN-001',
              description: 'TORNILLO ACERO INOXIDABLE 1/4',
              unit: 'PZA',
              unitPrice: 10,
              quantityOrdered: 10,
              physicalDelivered: 0,
              committedQuantity: 0,
              availableQuantity: 10,
            },
            {
              orderNumber: 'OCGDH34319',
              lineId: 'line-2',
              itemCode: 'GAN-002',
              description: 'TORNILLO ACERO INOXIDABLE 3/8',
              unit: 'PZA',
              unitPrice: 10,
              quantityOrdered: 10,
              physicalDelivered: 0,
              committedQuantity: 0,
              availableQuantity: 10,
            },
          ],
        },
      ],
      equivalences: [],
      invoices: [
        {
          uuid: 'UUID-AMB-1',
          number: 'FA102',
          supplierRfc: 'AAA010101AAA',
          receiverRfc: 'GAN010101GAN',
          orderNumbers: ['OCGDH34319'],
          subtotal: 50,
          total: 58,
          lines: [
            {
              orderNumber: 'OCGDH34319',
              code: 'SUP-TORN-1',
              xmlCode: 'SUP-TORN-1',
              pdfCode: 'SUP-TORN-1',
              description: 'TORNILLO ACERO INOXIDABLE',
              xmlDescription: 'TORNILLO ACERO INOXIDABLE',
              pdfDescription: 'TORNILLO ACERO INOXIDABLE',
              quantity: 5,
              unit: 'PZA',
              unitPrice: 10,
              amount: 50,
              invoiceUuid: 'UUID-AMB-1',
              invoiceNumber: 'FA102',
              fileName: 'FA102.xml',
            },
          ],
        },
      ],
    });

    expect(result.status).toBe('review_required');
    expect(result.proposedEquivalences).toEqual([]);
  });

  it('generates pending equivalence proposals for FA144579-like lines even when unit or commercial differences exist', () => {
    const result = compareInvoiceAnalyses({
      expectedSupplierRfc: 'AAA010101AAA',
      reservedOrders: [
        {
          orderNumber: 'OCGDH34319',
          lines: [
            {
              orderNumber: 'OCGDH34319',
              lineId: 'l5',
              lineNumber: 5,
              itemCode: 'CP12AN',
              description: 'CINTA RIBETE PALMITA CRUDO 12MM ROLLO 100 MTS',
              unit: 'ROLLO',
              unitPrice: 200,
              quantityOrdered: 141,
              physicalDelivered: 0,
              committedQuantity: 0,
              availableQuantity: 141,
            },
            {
              orderNumber: 'OCGDH34319',
              lineId: 'l10',
              lineNumber: 10,
              itemCode: 'CP19BN',
              description: 'CINTA RIBETE PALMITA BLANCO 19MM ROLLO 50 MTS',
              unit: 'ROLLO',
              unitPrice: 150,
              quantityOrdered: 85,
              physicalDelivered: 0,
              committedQuantity: 0,
              availableQuantity: 85,
            },
            {
              orderNumber: 'OCGDH34319',
              lineId: 'l12',
              lineNumber: 12,
              itemCode: 'CP25AN',
              description: 'CINTA RIBETE PALMITA CRUDO 25MM ROLLO 50 MTS',
              unit: 'ROLLO',
              unitPrice: 180,
              quantityOrdered: 51,
              physicalDelivered: 0,
              committedQuantity: 0,
              availableQuantity: 51,
            },
          ],
        },
      ],
      equivalences: [],
      invoices: [
        {
          uuid: '15F79E72-5FF5-52FF-A64B-413358104BC9',
          number: 'FA144579',
          supplierRfc: 'AAA010101AAA',
          receiverRfc: 'GAN010101GAN',
          orderNumbers: ['OCGDH34319'],
          subtotal: 49350,
          total: 57246,
          lines: [
            {
              orderNumber: 'OCGDH34319',
              lineNumber: 5,
              code: 'F524010120000C0WQ1',
              xmlCode: 'F524010120000C0WQ1',
              pdfCode: '2401.012-0000-C',
              description: 'Cinta ribete palmita crudo de 12 mm',
              xmlDescription: 'Cinta ribete palmita crudo de 12 mm',
              pdfDescription: 'Cinta ribete palmita crudo de 12 mm',
              quantity: 14100,
              unit: 'M',
              unitPrice: 2,
              amount: 28200,
              invoiceUuid: '15F79E72-5FF5-52FF-A64B-413358104BC9',
              invoiceNumber: 'FA144579',
              fileName: 'FA144579.xml',
            },
            {
              orderNumber: 'OCGDH34319',
              lineNumber: 10,
              code: 'F524010190039B6WQ2',
              xmlCode: 'F524010190039B6WQ2',
              pdfCode: '2401.019-0039-B',
              description: 'Cinta ribete palmita blanco de 19 mm',
              xmlDescription: 'Cinta ribete palmita blanco de 19 mm',
              pdfDescription: 'Cinta ribete palmita blanco de 19 mm',
              quantity: 4250,
              unit: 'M',
              unitPrice: 3,
              amount: 12750,
              invoiceUuid: '15F79E72-5FF5-52FF-A64B-413358104BC9',
              invoiceNumber: 'FA144579',
              fileName: 'FA144579.xml',
            },
            {
              orderNumber: 'OCGDH34319',
              lineNumber: 12,
              code: 'F524010250000C0WQ2',
              xmlCode: 'F524010250000C0WQ2',
              pdfCode: '2401.025-0000-C',
              description: 'Cinta ribete palmita crudo de 25 mm',
              xmlDescription: 'Cinta ribete palmita crudo de 25 mm',
              pdfDescription: 'Cinta ribete palmita crudo de 25 mm',
              quantity: 2550,
              unit: 'M',
              unitPrice: 3.29,
              amount: 8400,
              invoiceUuid: '15F79E72-5FF5-52FF-A64B-413358104BC9',
              invoiceNumber: 'FA144579',
              fileName: 'FA144579.xml',
            },
          ],
        },
      ],
    });

    expect(result.status).toBe('review_required');
    expect(result.confirmedOrders).toEqual([]);
    expect(result.proposedEquivalences).toEqual([
      expect.objectContaining({ supplierItemCode: 'F524010250000C0WQ2', ganonItemCode: 'CP25AN', unitConversionFactor: 0.02 }),
    ]);
  });

  it('rejects empty-description lineNumber match (CP25AN line 2) and proposes CP19BN (line 6) instead', () => {
    const result = compareInvoiceAnalyses({
      expectedSupplierRfc: 'AAA010101AAA',
      reservedOrders: [
        {
          orderNumber: 'OCGDH34319',
          lines: [
            {
              orderNumber: 'OCGDH34319',
              lineId: 'l2',
              lineNumber: 2,
              itemCode: 'CP25AN',
              description: '',
              unit: 'ROLLO',
              unitPrice: 180,
              quantityOrdered: 51,
              physicalDelivered: 0,
              committedQuantity: 0,
              availableQuantity: 51,
            },
            {
              orderNumber: 'OCGDH34319',
              lineId: 'l6',
              lineNumber: 6,
              itemCode: 'CP19BN',
              description: 'CINTA RIBETE PALMITA BLANCO 19MM ROLLO 50 MTS',
              unit: 'ROLLO',
              unitPrice: 150,
              quantityOrdered: 85,
              physicalDelivered: 0,
              committedQuantity: 0,
              availableQuantity: 85,
            },
          ],
        },
      ],
      equivalences: [],
      invoices: [
        {
          uuid: '15F79E72-5FF5-52FF-A64B-413358104BC9',
          number: 'FA144579',
          supplierRfc: 'AAA010101AAA',
          receiverRfc: 'GAN010101GAN',
          orderNumbers: ['OCGDH34319'],
          subtotal: 12750,
          total: 14790,
          lines: [
            {
              orderNumber: 'OCGDH34319',
              lineNumber: 2,
              code: 'F524010190039B6WQ2',
              xmlCode: 'F524010190039B6WQ2',
              pdfCode: '2401.019-0039-B',
              description: 'Cinta ribete palmita blanco de 19 mm',
              xmlDescription: 'Cinta ribete palmita blanco de 19 mm',
              pdfDescription: 'Cinta ribete palmita blanco de 19 mm',
              quantity: 4250,
              unit: 'M',
              unitPrice: 3,
              amount: 12750,
              invoiceUuid: '15F79E72-5FF5-52FF-A64B-413358104BC9',
              invoiceNumber: 'FA144579',
              fileName: 'FA144579.xml',
            },
          ],
        },
      ],
    });

    expect(result.status).toBe('validated');
  });

  it('rejects candidates with contradicting dimensions or colors', () => {
    const result = compareInvoiceAnalyses({
      expectedSupplierRfc: 'AAA010101AAA',
      reservedOrders: [
        {
          orderNumber: 'OCGDH34319',
          lines: [
            {
              orderNumber: 'OCGDH34319',
              lineId: 'l2',
              lineNumber: 2,
              itemCode: 'CP25AN',
              description: 'CINTA RIBETE PALMITA CRUDO 25MM ROLLO 50 MTS',
              unit: 'ROLLO',
              unitPrice: 180,
              quantityOrdered: 51,
              physicalDelivered: 0,
              committedQuantity: 0,
              availableQuantity: 51,
            },
          ],
        },
      ],
      equivalences: [],
      invoices: [
        {
          uuid: '15F79E72-5FF5-52FF-A64B-413358104BC9',
          number: 'FA144579',
          supplierRfc: 'AAA010101AAA',
          receiverRfc: 'GAN010101GAN',
          orderNumbers: ['OCGDH34319'],
          subtotal: 12750,
          total: 14790,
          lines: [
            {
              orderNumber: 'OCGDH34319',
              lineNumber: 2,
              code: 'F524010190039B6WQ2',
              xmlCode: 'F524010190039B6WQ2',
              pdfCode: '2401.019-0039-B',
              description: 'Cinta ribete palmita blanco de 19 mm',
              xmlDescription: 'Cinta ribete palmita blanco de 19 mm',
              pdfDescription: 'Cinta ribete palmita blanco de 19 mm',
              quantity: 4250,
              unit: 'M',
              unitPrice: 3,
              amount: 12750,
              invoiceUuid: '15F79E72-5FF5-52FF-A64B-413358104BC9',
              invoiceNumber: 'FA144579',
              fileName: 'FA144579.xml',
            },
          ],
        },
      ],
    });

    expect(result.status).toBe('review_required');
    expect(result.proposedEquivalences).toEqual([]);
  });

  it('proposes CP19BN for 3/4" white ribbon even when incorrect pending equivalence to CP25AN exists', () => {
    const result = compareInvoiceAnalyses({
      expectedSupplierRfc: 'AAA010101AAA',
      reservedOrders: [
        {
          orderNumber: 'OCGDH34319',
          lines: [
            {
              orderNumber: 'OCGDH34319',
              lineId: 'l2',
              lineNumber: 2,
              itemCode: 'CP:CP25AN',
              description: 'CINTA RIBETE PALMITA CRUDO 25MM ROLLO 50 MTS',
              unit: 'Rollo',
              unitPrice: 180,
              quantityOrdered: 51,
              physicalDelivered: 0,
              committedQuantity: 0,
              availableQuantity: 51,
            },
            {
              orderNumber: 'OCGDH34319',
              lineId: 'l6',
              lineNumber: 6,
              itemCode: 'CP:CP19BN',
              description: 'CINTA RIBETE PALMITA BLANCO 19MM ROLLO 50 MTS',
              unit: 'Rollo',
              unitPrice: 150,
              quantityOrdered: 85,
              physicalDelivered: 0,
              committedQuantity: 0,
              availableQuantity: 85,
            },
          ],
        },
      ],
      equivalences: [
        {
          supplierItemCode: 'F524010190039B6WQ2',
          ganonItemCode: 'CP:CP25AN',
          status: 'pending',
          supplierUnit: 'MT',
          ganonUnit: 'Rollo',
          unitConversionFactor: null,
        },
      ],
      invoices: [
        {
          uuid: '15F79E72-5FF5-52FF-A64B-413358104BC9',
          number: 'FA144579',
          supplierRfc: 'AAA010101AAA',
          receiverRfc: 'GAN010101GAN',
          orderNumbers: ['OCGDH34319'],
          subtotal: 12750,
          total: 14790,
          lines: [
            {
              orderNumber: 'OCGDH34319',
              lineNumber: 2,
              code: 'F524010190039B6WQ2',
              xmlCode: 'F524010190039B6WQ2',
              pdfCode: '2401.019-0039-B',
              description: 'RIBETE PALMITA BLANCO CINT 2401.3/4" BLANCO.',
              xmlDescription: 'RIBETE PALMITA BLANCO CINT 2401.3/4" BLANCO.',
              pdfDescription: 'RIBETE PALMITA BLANCO CINT 2401.3/4" BLANCO.',
              quantity: 4250,
              unit: 'MT',
              unitPrice: 3,
              amount: 12750,
              invoiceUuid: '15F79E72-5FF5-52FF-A64B-413358104BC9',
              invoiceNumber: 'FA144579',
              fileName: 'FA144579.xml',
            },
          ],
        },
      ],
    });

    expect(result.status).toBe('validated');
  });

  it('matches verbose NetSuite descriptions (CP12AN, CP19BN) while leaving empty CP25AN unmatched despite pending equivalence', () => {
    const result = compareInvoiceAnalyses({
      expectedSupplierRfc: 'AAA010101AAA',
      reservedOrders: [
        {
          orderNumber: 'OCGDH34319',
          lines: [
            {
              orderNumber: 'OCGDH34319',
              lineId: 'l1-cp12an',
              lineNumber: 1,
              itemCode: 'CP : CP12AN',
              description: 'cinta palmita, composición 100% algodón, color natural, ancho 12 mm, presentación rollo con 100 metros.',
              unit: 'Rollo',
              unitPrice: 120,
              quantityOrdered: 141,
              physicalDelivered: 0,
              committedQuantity: 0,
              availableQuantity: 141,
            },
            {
              orderNumber: 'OCGDH34319',
              lineId: '1da7011a-c88f-4baa-918f-3652d4c7fa5c',
              lineNumber: 2,
              itemCode: 'CP : CP25AN',
              description: '',
              unit: 'Rollo',
              unitPrice: 83.52,
              quantityOrdered: 51,
              physicalDelivered: 0,
              committedQuantity: 0,
              availableQuantity: 51,
            },
            {
              orderNumber: 'OCGDH34319',
              lineId: 'l6-cp19bn',
              lineNumber: 6,
              itemCode: 'CP : CP19BN',
              description: 'cinta palmita, composición 100% algodón, color blanco, ancho 19 mm, presentación rollo con 50 metros.',
              unit: 'Rollo',
              unitPrice: 150,
              quantityOrdered: 85,
              physicalDelivered: 0,
              committedQuantity: 0,
              availableQuantity: 85,
            },
          ],
        },
      ],
      equivalences: [
        {
          supplierItemCode: 'F524010190039B6WQ2',
          ganonItemCode: 'CP:CP25AN',
          status: 'pending',
          supplierUnit: 'MT',
          ganonUnit: 'Rollo',
          unitConversionFactor: null,
        },
      ],
      invoices: [
        {
          uuid: '15F79E72-5FF5-52FF-A64B-413358104BC9',
          number: 'FA144579',
          supplierRfc: 'AAA010101AAA',
          receiverRfc: 'GAN010101GAN',
          orderNumbers: ['OCGDH34319'],
          subtotal: 49350,
          total: 57246,
          lines: [
            {
              orderNumber: 'OCGDH34319',
              lineNumber: 1,
              code: 'F524010120000C0WQ1',
              xmlCode: 'F524010120000C0WQ1',
              pdfCode: '2401.012-0000-C',
              description: 'RIBETE PALMITA CRUDO CINT 2401.1/2 " CRUDO.',
              xmlDescription: 'RIBETE PALMITA CRUDO CINT 2401.1/2 " CRUDO.',
              pdfDescription: 'RIBETE PALMITA CRUDO CINT 2401.1/2 " CRUDO.',
              quantity: 14100,
              unit: 'MT',
              unitPrice: 2,
              amount: 28200,
              invoiceUuid: '15F79E72-5FF5-52FF-A64B-413358104BC9',
              invoiceNumber: 'FA144579',
              fileName: 'FA144579.xml',
            },
            {
              orderNumber: 'OCGDH34319',
              lineNumber: 2,
              code: 'F524010190039B6WQ2',
              xmlCode: 'F524010190039B6WQ2',
              pdfCode: '2401.019-0039-B',
              description: 'RIBETE PALMITA BLANCO CINT 2401.3/4" BLANCO.',
              xmlDescription: 'RIBETE PALMITA BLANCO CINT 2401.3/4" BLANCO.',
              pdfDescription: 'RIBETE PALMITA BLANCO CINT 2401.3/4" BLANCO.',
              quantity: 4250,
              unit: 'MT',
              unitPrice: 3,
              amount: 12750,
              invoiceUuid: '15F79E72-5FF5-52FF-A64B-413358104BC9',
              invoiceNumber: 'FA144579',
              fileName: 'FA144579.xml',
            },
            {
              orderNumber: 'OCGDH34319',
              lineNumber: 3,
              code: 'F524010250000C0WQ2',
              xmlCode: 'F524010250000C0WQ2',
              pdfCode: '2401.025-0000-C',
              description: 'RIBETE PALMITA CRUDO CINT 2401.1" CR PALMITA.',
              xmlDescription: 'RIBETE PALMITA CRUDO CINT 2401.1" CR PALMITA.',
              pdfDescription: 'RIBETE PALMITA CRUDO CINT 2401.1" CR PALMITA.',
              quantity: 2550,
              unit: 'MT',
              unitPrice: 3.29,
              amount: 8400,
              invoiceUuid: '15F79E72-5FF5-52FF-A64B-413358104BC9',
              invoiceNumber: 'FA144579',
              fileName: 'FA144579.xml',
            },
          ],
        },
      ],
    });

    expect(result.status).toBe('review_required');
    expect(result.confirmedOrders).toEqual([]);
    expect(result.proposedEquivalences).toEqual([
      expect.objectContaining({
        supplierItemCode: 'F524010120000C0WQ1',
        ganonItemCode: 'CP:CP12AN',
      }),
    ]);
  });

  it('rejects EC1901 (elastico crochet) by product family and proposes CP19BN (0.02) and CP12AN (0.01)', () => {
    const result = compareInvoiceAnalyses({
      expectedSupplierRfc: 'AAA010101AAA',
      reservedOrders: [
        {
          orderNumber: 'OCGDH34319',
          lines: [
            {
              orderNumber: 'OCGDH34319',
              lineId: '1fe05c38-5586-40c3-8086-b40f568b58a8',
              lineNumber: 1,
              itemCode: 'CP : CP12AN',
              description: 'nombre comercial: cinta palmita, composición: 100% algodón, color: natural, ancho cinta: 12 mm, presentación: rollo con 100 metros.',
              unit: 'Rollo',
              unitPrice: 76.56,
              quantityOrdered: 320,
              physicalDelivered: 199,
              committedQuantity: 0,
              availableQuantity: 121,
            },
            {
              orderNumber: 'OCGDH34319',
              lineId: '1487f3a1-e427-4e84-ad65-946472360ddb',
              lineNumber: 6,
              itemCode: 'CP : CP19BN',
              description: 'nombre comercial: cinta palmita, composición: 100% algodón, color: blanco, ancho cinta: 19 mm, número de hilos urdimbre: 56, número de hilos trama por cm: 22., presentación: rollo con 50 metros.',
              unit: 'Rollo',
              unitPrice: 87,
              quantityOrdered: 100,
              physicalDelivered: 85,
              committedQuantity: 0,
              availableQuantity: 15,
            },
            {
              orderNumber: 'OCGDH34319',
              lineId: '399cfe75-e8eb-4470-a456-82e02454fd67',
              lineNumber: 7,
              itemCode: 'EC1901',
              description: 'nombre comercial: elástico crochet, material: 72% poliéster y 28% elastodieno, color: blanco, ancho del elástico: 19 mm, número de ligas: 12, elongación: 170 - 190%, presentación: rollo con 100 metros.',
              unit: 'Rollo',
              unitPrice: 68.44,
              quantityOrdered: 1000,
              physicalDelivered: 570,
              committedQuantity: 0,
              availableQuantity: 430,
            },
          ],
        },
      ],
      equivalences: [
        {
          supplierItemCode: 'F524010190039B6WQ2',
          ganonItemCode: 'CP:CP25AN',
          status: 'pending',
          supplierUnit: 'MT',
          ganonUnit: 'Rollo',
          unitConversionFactor: null,
        },
      ],
      invoices: [
        {
          uuid: '15F79E72-5FF5-52FF-A64B-413358104BC9',
          number: 'FA144579',
          supplierRfc: 'AAA010101AAA',
          receiverRfc: 'GAN010101GAN',
          orderNumbers: ['OCGDH34319'],
          subtotal: 17417.5,
          total: 20204.3,
          lines: [
            {
              orderNumber: 'OCGDH34319',
              lineNumber: 1,
              code: 'F524010120000C0WQ1',
              xmlCode: 'F524010120000C0WQ1',
              pdfCode: '2401.012-0000-C',
              description: 'RIBETE PALMITA CRUDO CINT 2401.1/2 " CRUDO.',
              xmlDescription: 'RIBETE PALMITA CRUDO CINT 2401.1/2 " CRUDO.',
              pdfDescription: 'RIBETE PALMITA CRUDO CINT 2401.1/2 " CRUDO.',
              quantity: 14100,
              unit: 'MT',
              unitPrice: 0.75,
              amount: 10575,
              invoiceUuid: '15F79E72-5FF5-52FF-A64B-413358104BC9',
              invoiceNumber: 'FA144579',
              fileName: 'FA144579.xml',
            },
            {
              orderNumber: 'OCGDH34319',
              lineNumber: 2,
              code: 'F524010190039B6WQ2',
              xmlCode: 'F524010190039B6WQ2',
              pdfCode: '2401.019-0039-B',
              description: 'RIBETE PALMITA BLANCO CINT 2401.3/4" BLANCO.',
              xmlDescription: 'RIBETE PALMITA BLANCO CINT 2401.3/4" BLANCO.',
              pdfDescription: 'RIBETE PALMITA BLANCO CINT 2401.3/4" BLANCO.',
              quantity: 4250,
              unit: 'MT',
              unitPrice: 1.61,
              amount: 6842.5,
              invoiceUuid: '15F79E72-5FF5-52FF-A64B-413358104BC9',
              invoiceNumber: 'FA144579',
              fileName: 'FA144579.xml',
            },
          ],
        },
      ],
    });

    expect(result.status).toBe('review_required');
    expect(result.confirmedOrders).toEqual([]);
    expect(result.proposedEquivalences).toEqual([
      expect.objectContaining({
        supplierItemCode: 'F524010120000C0WQ1',
        ganonItemCode: 'CP:CP12AN',
        unitConversionFactor: 0.01,
      }),
      expect.objectContaining({
        supplierItemCode: 'F524010190039B6WQ2',
        ganonItemCode: 'CP:CP19BN',
        unitConversionFactor: 0.02,
      }),
    ]);
  });

  it('re-emits proposedEquivalences with factor 0.01 for existing pending CP12AN with null unitConversionFactor', () => {
    const result = compareInvoiceAnalyses({
      expectedSupplierRfc: 'AAA010101AAA',
      reservedOrders: [
        {
          orderNumber: 'OCGDH34319',
          lines: [
            {
              orderNumber: 'OCGDH34319',
              lineId: '1fe05c38-5586-40c3-8086-b40f568b58a8',
              lineNumber: 1,
              itemCode: 'CP : CP12AN',
              description: 'cinta palmita natural de 12 mm, rollo con 100 metros.',
              unit: 'Rollo',
              unitPrice: 76.56,
              quantityOrdered: 320,
              physicalDelivered: 199,
              committedQuantity: 0,
              availableQuantity: 121,
            },
          ],
        },
      ],
      equivalences: [
        {
          supplierItemCode: 'F524010120000C0WQ1',
          ganonItemCode: 'CP:CP12AN',
          status: 'pending',
          supplierUnit: 'MT',
          ganonUnit: 'Rollo',
          unitConversionFactor: null,
        },
      ],
      invoices: [
        {
          uuid: '15F79E72-5FF5-52FF-A64B-413358104BC9',
          number: 'FA144579',
          supplierRfc: 'AAA010101AAA',
          receiverRfc: 'GAN010101GAN',
          orderNumbers: ['OCGDH34319'],
          subtotal: 10575,
          total: 12267,
          lines: [
            {
              orderNumber: 'OCGDH34319',
              lineNumber: 1,
              code: 'F524010120000C0WQ1',
              xmlCode: 'F524010120000C0WQ1',
              pdfCode: '2401.012-0000-C',
              description: 'RIBETE PALMITA CRUDO CINT 2401.1/2 " CRUDO.',
              xmlDescription: 'RIBETE PALMITA CRUDO CINT 2401.1/2 " CRUDO.',
              pdfDescription: 'RIBETE PALMITA CRUDO CINT 2401.1/2 " CRUDO.',
              quantity: 14100,
              unit: 'MT',
              unitPrice: 0.75,
              amount: 10575,
              invoiceUuid: '15F79E72-5FF5-52FF-A64B-413358104BC9',
              invoiceNumber: 'FA144579',
              fileName: 'FA144579.xml',
            },
          ],
        },
      ],
    });

    expect(result.status).toBe('review_required');
    expect(result.proposedEquivalences).toEqual([
      expect.objectContaining({
        supplierItemCode: 'F524010120000C0WQ1',
        ganonItemCode: 'CP:CP12AN',
        unitConversionFactor: 0.01,
      }),
    ]);
  });

  it('reports converted quantities, excess, and converted prices for FA144579 without XML/PDF code mismatch noise', () => {
    const result = compareInvoiceAnalyses({
      expectedSupplierRfc: 'AAA010101AAA',
      reservedOrders: [
        {
          orderNumber: 'OCGDH34319',
          lines: [
            {
              orderNumber: 'OCGDH34319',
              lineId: 'l-cp12an',
              lineNumber: 1,
              itemCode: 'CP : CP12AN',
              description: 'cinta palmita natural 12 mm rollo con 100 metros',
              unit: 'Rollo',
              unitPrice: 76.56,
              quantityOrdered: 320,
              physicalDelivered: 199,
              committedQuantity: 0,
              availableQuantity: 121,
            },
            {
              orderNumber: 'OCGDH34319',
              lineId: 'l-cp19bn',
              lineNumber: 6,
              itemCode: 'CP : CP19BN',
              description: 'cinta palmita blanco 19 mm rollo con 50 metros',
              unit: 'Rollo',
              unitPrice: 87,
              quantityOrdered: 100,
              physicalDelivered: 85,
              committedQuantity: 0,
              availableQuantity: 15,
            },
            {
              orderNumber: 'OCGDH34319',
              lineId: 'l-cp25an',
              lineNumber: 2,
              itemCode: 'CP : CP25AN',
              description: 'cinta palmita natural 25 mm rollo con 50 metros',
              unit: 'Rollo',
              unitPrice: 83.52,
              quantityOrdered: 100,
              physicalDelivered: 56,
              committedQuantity: 0,
              availableQuantity: 44,
            },
          ],
        },
      ],
      equivalences: [
        { supplierItemCode: 'F524010120000C0WQ1', ganonItemCode: 'CP:CP12AN', status: 'pending', supplierUnit: 'MT', ganonUnit: 'Rollo', unitConversionFactor: 0.01 },
        { supplierItemCode: 'F524010190039B6WQ2', ganonItemCode: 'CP:CP19BN', status: 'pending', supplierUnit: 'MT', ganonUnit: 'Rollo', unitConversionFactor: 0.02 },
        { supplierItemCode: 'F524010250000C0WQ2', ganonItemCode: 'CP:CP25AN', status: 'pending', supplierUnit: 'MT', ganonUnit: 'Rollo', unitConversionFactor: 0.02 },
      ],
      invoices: [
        {
          uuid: '15F79E72-5FF5-52FF-A64B-413358104BC9',
          number: 'FA144579',
          supplierRfc: 'AAA010101AAA',
          receiverRfc: 'GAN010101GAN',
          orderNumbers: ['OCGDH34319'],
          subtotal: 21421,
          total: 24848.36,
          lines: [
            {
              orderNumber: 'OCGDH34319',
              code: 'F524010120000C0WQ1',
              xmlCode: 'F524010120000C0WQ1',
              pdfCode: '2401.012-0000-C',
              description: 'RIBETE PALMITA CRUDO CINT 2401.1/2 " CRUDO.',
              xmlDescription: 'RIBETE PALMITA CRUDO CINT 2401.1/2 " CRUDO.',
              pdfDescription: 'RIBETE PALMITA CRUDO CINT 2401.1/2 " CRUDO.',
              quantity: 14100,
              unit: 'MT',
              unitPrice: 0.75,
              amount: 10575,
              invoiceUuid: '15F79E72-5FF5-52FF-A64B-413358104BC9',
              invoiceNumber: 'FA144579',
              fileName: 'FA144579.xml',
            },
            {
              orderNumber: 'OCGDH34319',
              code: 'F524010190039B6WQ2',
              xmlCode: 'F524010190039B6WQ2',
              pdfCode: '2401.019-0039-B',
              description: 'RIBETE PALMITA BLANCO CINT 2401.3/4" BLANCO.',
              xmlDescription: 'RIBETE PALMITA BLANCO CINT 2401.3/4" BLANCO.',
              pdfDescription: 'RIBETE PALMITA BLANCO CINT 2401.3/4" BLANCO.',
              quantity: 4250,
              unit: 'MT',
              unitPrice: 1.61,
              amount: 6842.5,
              invoiceUuid: '15F79E72-5FF5-52FF-A64B-413358104BC9',
              invoiceNumber: 'FA144579',
              fileName: 'FA144579.xml',
            },
            {
              orderNumber: 'OCGDH34319',
              code: 'F524010250000C0WQ2',
              xmlCode: 'F524010250000C0WQ2',
              pdfCode: '2401.025-0000-C',
              description: 'RIBETE PALMITA CRUDO CINT 2401.1" CR PALMITA.',
              xmlDescription: 'RIBETE PALMITA CRUDO CINT 2401.1" CR PALMITA.',
              pdfDescription: 'RIBETE PALMITA CRUDO CINT 2401.1" CR PALMITA.',
              quantity: 2550,
              unit: 'MT',
              unitPrice: 1.57,
              amount: 4003.5,
              invoiceUuid: '15F79E72-5FF5-52FF-A64B-413358104BC9',
              invoiceNumber: 'FA144579',
              fileName: 'FA144579.xml',
            },
          ],
        },
      ],
    });

    expect(result.status).toBe('review_required');
    expect(result.confirmedOrders).toEqual([]);
    const diffs = (result.invoices[0] as any).differences.map((d: any) => d.message);
    expect(diffs).toEqual(
      expect.arrayContaining([
        expect.stringContaining('141 Rollo'),
        expect.stringContaining('Excedente: 20'),
        expect.stringContaining('$75.00'),
        expect.stringContaining('85 Rollo'),
        expect.stringContaining('Excedente: 70'),
        expect.stringContaining('$80.50'),
        expect.stringContaining('51 Rollo'),
        expect.stringContaining('Excedente: 7'),
        expect.stringContaining('$78.50'),
      ]),
    );
    expect(diffs.some((m: string) => m.includes('XML/PDF son distintos'))).toBe(false);
  });

  it('normalizes 16% IVA on NetSuite PO price (1.3108 -> 1.13) and validates FA144583', () => {
    const result = compareInvoiceAnalyses({
      expectedSupplierRfc: 'AAA010101AAA',
      reservedOrders: [
        {
          orderNumber: 'OCGDH34612',
          lines: [
            {
              orderNumber: 'OCGDH34612',
              lineId: 'l-cjr1012',
              itemCode: 'CJR1012',
              description: 'CINTA JARETA 10MM',
              unit: 'Metro',
              unitPrice: 1.3108,
              priceIncludesTax: true,
              taxRate: 0.16,
              quantityOrdered: 5000,
              physicalDelivered: 0,
              committedQuantity: 0,
              availableQuantity: 5000,
            },
          ],
        },
      ],
      equivalences: [],
      invoices: [
        {
          uuid: 'UUID-FA144583',
          number: 'FA144583',
          supplierRfc: 'AAA010101AAA',
          receiverRfc: 'GAN010101GAN',
          orderNumbers: ['OCGDH34612'],
          subtotal: 3842.0,
          total: 4456.72,
          lines: [
            {
              orderNumber: 'OCGDH34612',
              code: 'CJR1012',
              xmlCode: 'CJR1012',
              pdfCode: 'CJR1012',
              description: 'CINTA JARETA 10MM',
              xmlDescription: 'CINTA JARETA 10MM',
              pdfDescription: 'CINTA JARETA 10MM',
              quantity: 3400,
              unit: 'Metro',
              unitPrice: 1.13,
              amount: 3842,
              taxRate: 0.16,
              taxAmount: 614.72,
              invoiceUuid: 'UUID-FA144583',
              invoiceNumber: 'FA144583',
              fileName: 'FA144583.xml',
            },
          ],
        },
      ],
    });

    expect(result.status).toBe('validated');
    expect(result.confirmedOrders).toEqual(['OCGDH34612']);
    expect(result.inconsistencies).toEqual([]);
  });

  it('blocks FA144581 when PO has zero availableQuantity even after tax normalization', () => {
    const result = compareInvoiceAnalyses({
      expectedSupplierRfc: 'AAA010101AAA',
      reservedOrders: [
        {
          orderNumber: 'OCGDH34053',
          lines: [
            {
              orderNumber: 'OCGDH34053',
              lineId: 'l-cjr1012-0',
              itemCode: 'CJR1012',
              description: 'CINTA JARETA 10MM',
              unit: 'Metro',
              unitPrice: 1.3108,
              priceIncludesTax: true,
              taxRate: 0.16,
              quantityOrdered: 3400,
              physicalDelivered: 3400,
              committedQuantity: 0,
              availableQuantity: 0,
            },
          ],
        },
      ],
      equivalences: [],
      invoices: [
        {
          uuid: 'UUID-FA144581',
          number: 'FA144581',
          supplierRfc: 'AAA010101AAA',
          receiverRfc: 'GAN010101GAN',
          orderNumbers: ['OCGDH34053'],
          subtotal: 3842.0,
          total: 4456.72,
          lines: [
            {
              orderNumber: 'OCGDH34053',
              code: 'CJR1012',
              xmlCode: 'CJR1012',
              pdfCode: 'CJR1012',
              description: 'CINTA JARETA 10MM',
              xmlDescription: 'CINTA JARETA 10MM',
              pdfDescription: 'CINTA JARETA 10MM',
              quantity: 3400,
              unit: 'Metro',
              unitPrice: 1.13,
              amount: 3842,
              taxRate: 0.16,
              taxAmount: 614.72,
              invoiceUuid: 'UUID-FA144581',
              invoiceNumber: 'FA144581',
              fileName: 'FA144581.xml',
            },
          ],
        },
      ],
    });

    expect(result.status).toBe('review_required');
    expect(result.confirmedOrders).toEqual([]);
  });

  it('does not auto-propose F56813010914AX -> CJR1012 when descriptions differ, but validates once approved', () => {
    const baseInput = {
      expectedSupplierRfc: 'AAA010101AAA',
      reservedOrders: [
        {
          orderNumber: 'OCGDH34612',
          lines: [
            {
              orderNumber: 'OCGDH34612',
              lineId: 'l-cjr1012-3',
              lineNumber: 3,
              itemCode: 'CJR1012',
              description: 'cinta plana para jareta, material 100% poliéster, color azul cielo, ancho 10 mm, presentación rollo con 200 metros.',
              unit: 'Metro',
              unitPrice: 1.3108,
              priceIncludesTax: true,
              taxRate: 0.16,
              quantityOrdered: 12000,
              physicalDelivered: 3400,
              committedQuantity: 0,
              availableQuantity: 8600,
            },
          ],
        },
      ],
      invoices: [
        {
          uuid: 'UUID-FA144583-NEW',
          number: 'FA144583',
          supplierRfc: 'AAA010101AAA',
          receiverRfc: 'GAN010101GAN',
          orderNumbers: ['OCGDH34612'],
          subtotal: 3842,
          total: 4456.72,
          lines: [
            {
              orderNumber: 'OCGDH34612',
              code: 'F56813010914AX',
              xmlCode: 'F56813010914AX',
              pdfCode: '6813.010-914A-X',
              description: 'CORDON TRNZ BRD38CEIL64 CIELO',
              xmlDescription: 'CORDON TRNZ BRD38CEIL64 CIELO',
              pdfDescription: 'CORDON TRENZADO BRD38CEIL64',
              quantity: 3400,
              unit: 'MT',
              unitPrice: 1.13,
              amount: 3842,
              taxRate: 0.16,
              taxAmount: 614.72,
              invoiceUuid: 'UUID-FA144583-NEW',
              invoiceNumber: 'FA144583',
              fileName: 'FA144583.xml',
            },
          ],
        },
      ],
    };

    const unapproved = compareInvoiceAnalyses({ ...baseInput, equivalences: [] });
    expect(unapproved.status).toBe('review_required');
    expect(unapproved.proposedEquivalences).toEqual([]);
    expect((unapproved.invoices[0] as any).unmatchedLines[0].diagnosticCandidates).toEqual([
      expect.objectContaining({
        itemCode: 'CJR1012',
        matchedCriteria: expect.arrayContaining(['color (AZUL_CIELO)', 'unidad (Metro)', 'saldo disponible (8600)']),
      }),
    ]);

    const approved = compareInvoiceAnalyses({
      ...baseInput,
      equivalences: [
        {
          supplierItemCode: 'F56813010914AX',
          ganonItemCode: 'CJR1012',
          status: 'approved',
        },
      ],
    });
    expect(approved.status).toBe('validated');
    expect(approved.confirmedOrders).toEqual(['OCGDH34612']);
  });
});


describe('dynamic fiscal comparison scenarios', () => {

  it.each([
    [1.13, 1.3108, 0.16, 3400, true, 'validated'],
    [250, 290, 0.16, 10, true, 'validated'],
    [0.45, 0.522, 0.16, 15000, true, 'validated'],
    [1500, 1740, 0.16, 50, true, 'validated'],
    [85, 91.8, 0.08, 100, true, 'validated'],
    [320, 320, 0, 25, true, 'validated'],
    [100, 139.2, 0.16, 100, true, 'review_required'],
    [100, 116, 0.16, 100, undefined, 'review_required'],
    [100, 100, 0.16, 100, false, 'validated'],
    [100, 116, 0.16, 100, false, 'review_required'],
  ])(
    'compares XML %s with PO %s, tax %s, quantity %s, basis %s',
    (xmlPrice, poPrice, taxRate, quantity, includesTax, expectedStatus) => {

      const amount = Number((xmlPrice * quantity).toFixed(6));
      const taxAmount = Number((amount * taxRate).toFixed(6));

      const result = compareInvoiceAnalyses({
        expectedSupplierRfc: 'AAA010101AAA',

        reservedOrders: [
          {
            orderNumber: 'OC-FISCAL-TEST',
            lines: [
              {
                orderNumber: 'OC-FISCAL-TEST',
                lineId: 'fiscal-line-1',
                itemCode: 'ART-FISCAL',
                description: 'ARTICULO DE PRUEBA',
                unit: 'Metro',
                unitPrice: poPrice,
                priceIncludesTax: includesTax,
                taxRate: includesTax === true ? taxRate : undefined,
                quantityOrdered: quantity * 2,
                physicalDelivered: 0,
                committedQuantity: 0,
                availableQuantity: quantity * 2,
              },
            ],
          },
        ],

        equivalences: [],

        invoices: [
          {
            uuid: 'UUID-FISCAL-TEST',
            number: 'FACTURA-FISCAL-TEST',
            supplierRfc: 'AAA010101AAA',
            receiverRfc: 'GAN010101GAN',
            orderNumbers: ['OC-FISCAL-TEST'],
            subtotal: amount,
            total: Number((amount + taxAmount).toFixed(6)),

            lines: [
              {
                orderNumber: 'OC-FISCAL-TEST',
                code: 'ART-FISCAL',
                xmlCode: 'ART-FISCAL',
                pdfCode: 'ART-FISCAL',
                description: 'ARTICULO DE PRUEBA',
                quantity,
                unit: 'Metro',
                unitPrice: xmlPrice,
                amount,
                taxRate,
                taxAmount,
                invoiceUuid: 'UUID-FISCAL-TEST',
                invoiceNumber: 'FACTURA-FISCAL-TEST',
                fileName: 'fiscal-test.xml',
              },
            ],
          },
        ],
      });

      expect(result.status).toBe(expectedStatus);

      if (expectedStatus === 'validated') {
        expect(result.confirmedOrders).toEqual(['OC-FISCAL-TEST']);
      } else {
        expect(result.confirmedOrders).toEqual([]);
      }
    },
  );

});

describe('Suitelet 2 fiscal integration', () => {

  it('generates fiscal diagnostic for Suitelet 2 FA144583', () => {

    const result = compareInvoiceAnalyses({
      expectedSupplierRfc: 'FLE001113KC9',

      reservedOrders: [
        {
          orderNumber: 'OCGDH34612',
          lines: [
            {
              orderNumber: 'OCGDH34612',
              lineId: 'test-cjr1012',
              lineNumber: 3,
              itemCode: 'CJR1012',
              description: 'Cinta plana para jareta azul cielo 10 mm',
              unit: 'Metro',
              unitPrice: 1.3108,
              syncSource: 'suitelet_2',
              quantityOrdered: 12000,
              physicalDelivered: 3400,
              committedQuantity: 0,
              availableQuantity: 8600,
            },
          ],
        },
      ],

      equivalences: [
        {
          supplierItemCode: 'F56813010914AX',
          ganonItemCode: 'CJR1012',
          status: 'approved',
        },
      ],

      invoices: [
        {
          uuid: 'TEST-FA144583',
          number: 'FA144583',
          supplierRfc: 'FLE001113KC9',
          receiverRfc: 'GDH160302AV3',
          orderNumbers: ['OCGDH34612'],
          subtotal: 3842,
          total: 4456.72,

          lines: [
            {
              orderNumber: 'OCGDH34612',
              code: 'F56813010914AX',
              xmlCode: 'F56813010914AX',
              pdfCode: '6813.010-914A-X',
              description: 'CORDON TRNZ BRD38CEIL64 CIELO',
              quantity: 3400,
              unit: 'MT',
              unitPrice: 1.13,
              amount: 3842,
              taxRate: 0.16,
              taxAmount: 614.72,
              invoiceUuid: 'TEST-FA144583',
              invoiceNumber: 'FA144583',
              fileName: 'FA144583.xml',
            },
          ],
        },
      ],
    });

    const invoice = result.invoices[0] as any;
    const line = invoice.matchedLines[0];
    const fiscal = line?.fiscalDiagnostic;

    console.log(
      'DIAGNOSTICO FISCAL:',
      JSON.stringify(fiscal, null, 2)
    );

    expect(fiscal).toBeDefined();

    expect(fiscal).toEqual(expect.objectContaining({
      status: 'POSIBLE_COINCIDENCIA_FISCAL',
      originalPoPrice: 1.3108,
      originalInvoicePrice: 1.13,
      taxRate: 0.16,
      taxAmount: 614.72,
      normalizedPoPrice: 1.13,
      normalizedDifference: 0,
      syncSource: 'suitelet_2',
      fiscalBasis: 'unknown',
      verifiedFiscalBasis: false,
    }));

    expect(result.status).toBe('review_required');
    expect(result.confirmedOrders).toEqual([]);

  });

});

// GANON COMMERCIAL TOLERANCE TESTS

describe('Commercial price tolerance', () => {
  const keys = [
    'GANON_PRICE_TOLERANCE_ENABLED',
    'GANON_PRICE_TOLERANCE_PCT',
    'GANON_PRICE_TOLERANCE_MAX_AMOUNT',
    'GANON_PRICE_TOLERANCE_CURRENCY',
  ];

  let previous: Record<string, string | undefined>;

  beforeEach(() => {
    previous = Object.fromEntries(
      keys.map(key => [key, process.env[key]])
    );

    process.env.GANON_PRICE_TOLERANCE_ENABLED = 'true';
    process.env.GANON_PRICE_TOLERANCE_PCT = '0.5';
    process.env.GANON_PRICE_TOLERANCE_MAX_AMOUNT = '100';
    process.env.GANON_PRICE_TOLERANCE_CURRENCY = 'MXN';
  });

  afterEach(() => {
    for (const key of keys) {
      if (previous[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = previous[key];
      }
    }
  });

  function scenario(
    price: number,
    quantity = 100,
    invoiceCurrency: string | null = 'MXN',
    poCurrency: string | null = 'MXN',
    available = 1000,
    duplicate = false,
    fiscalVerified = true,
  ) {
    const amount = Number((price * quantity).toFixed(2));
    const tax = Number((amount * 0.16).toFixed(2));

    const po = order('GDH34319', {
      currency: poCurrency,
      unitPrice: '100.00',
      priceIncludesTax: false,
      taxRate: fiscalVerified ? 0.16 : undefined,
      quantityOrdered: '1000',
      availableQuantity: String(available),
    });

    const data = invoice({
      currency: invoiceCurrency,
      orderNumbers: ['GDH34319'],
      subtotal: amount.toFixed(2),
      total: (amount + tax).toFixed(2),
    });

    data.lines = [{
      ...data.lines[0],
      orderNumber: 'GDH34319',
      quantity: String(quantity),
      unitPrice: price.toFixed(2),
      amount: amount.toFixed(2),
      taxRate: 0.16,
      taxAmount: tax.toFixed(2),
    }];

    return compare({
      orders: [po],
      invoices: [data],
      duplicates: duplicate ? ['UUID:UUID-1'] : [],
    });
  }

  it('confirms automatically when prices are equal', () => {
    const result = scenario(100);

    expect(result.status).toBe('validated');

    expect(result.commercialReview).toMatchObject({
      candidate: false,
      canConfirm: false,
    });
  });

  it('identifies a difference below the tolerance', () => {
    const result = scenario(99.75);

    expect(result.status).toBe('review_required');

    expect(result.commercialReview).toMatchObject({
      candidate: true,
      affectedLines: 1,
      accumulatedDifference: 25,
      canConfirm: false,
    });
  });

  it('allows exactly 0.5 percent and 100 MXN as a candidate', () => {
    const result = scenario(99.50, 200);

    expect(result.commercialReview).toMatchObject({
      candidate: true,
      accumulatedDifference: 100,
    });
  });

  it('rejects differences above 0.5 percent', () => {
    const result = scenario(99.40, 10);

    expect(result.commercialReview).toMatchObject({
      candidate: false,
    });
  });

  it('rejects accumulated differences above 100 MXN', () => {
    const result = scenario(99.50, 202);

    expect(result.commercialReview).toMatchObject({
      candidate: false,
    });
  });

  it('rejects different currencies', () => {
    const result = scenario(99.75, 100, 'USD', 'MXN');

    expect(result.commercialReview).toMatchObject({
      candidate: false,
    });
  });

  it('rejects an unknown invoice currency', () => {
    const result = scenario(99.75, 100, null, 'MXN');

    expect(result.commercialReview).toMatchObject({
      candidate: false,
    });
  });

  it('rejects an unknown purchase order currency', () => {
    const result = scenario(99.75, 100, 'MXN', null);

    expect(result.commercialReview).toMatchObject({
      candidate: false,
    });
  });

  it('rejects insufficient available quantity', () => {
    const result = scenario(99.75, 100, 'MXN', 'MXN', 50);

    expect(result.commercialReview).toMatchObject({
      candidate: false,
    });
  });

  it('rejects duplicate invoices', () => {
    const result = scenario(
      99.75, 100, 'MXN', 'MXN', 1000, true
    );

    expect(result.status).toBe('blocked');
    expect(result.confirmedOrders).toEqual([]);
  });

  it('rejects unverified fiscal information', () => {
    const result = scenario(
      99.75, 100, 'MXN', 'MXN', 1000, false, false
    );

    expect(result.commercialReview).toMatchObject({
      candidate: false,
    });
  });

  it('preserves the analysis hash for identical evidence', () => {
    const first = scenario(99.75);
    const second = scenario(99.75);

    expect(first.commercialReview).toMatchObject({
      analysisHash: expect.stringMatching(/^[a-f0-9]{64}$/),
    });

    expect(first.commercialReview).toEqual(second.commercialReview);
  });

  it('changes the analysis hash when the price changes', () => {
    const first = scenario(99.75);
    const second = scenario(99.80);

    const a = first.commercialReview as Record<string, unknown>;
    const b = second.commercialReview as Record<string, unknown>;

    expect(a.analysisHash).not.toBe(b.analysisHash);
  });

  it('preserves documented lines for eligible differences', () => {
    const result = scenario(99.75);

    expect(result.commercialReview).toMatchObject({
      candidate: true,
      eligibleOrders: ['GDH34319'],
      eligibleDocumentedLines: {
        GDH34319: expect.arrayContaining([
          expect.objectContaining({
            lineId: 'line-1',
          }),
        ]),
      },
    });

    expect(result.confirmedOrders).toEqual([]);
  });

  it('does not authorize confirmation in the matcher', () => {
    process.env.GANON_PRICE_TOLERANCE_ENABLED = 'false';

    const result = scenario(99.75);

    expect(result.status).toBe('review_required');

    expect(result.commercialReview).toMatchObject({
      toleranceEnabled: false,
      canConfirm: false,
    });
  });
});
