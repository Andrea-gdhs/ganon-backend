import { N8nDocumentValidationService } from './n8n-document-validation.service';

describe('N8nDocumentValidationService', () => {
  let service: N8nDocumentValidationService;

  beforeEach(() => {
    service = new N8nDocumentValidationService();
  });

  it('consolidates multiple invoices, preserves legitimate items, and rejects missing estadoGeneral', () => {
    const payload = {
      estadoGeneral: 'VALIDADO',
      siguienteEtapa: 'COMPARAR_OC',
      facturas: [
        {
          estadoDocumental: 'VALIDADO',
          factura: {
            uuid: 'uuid-f1',
            numero: 'F-1001',
            archivo: 'factura1.xml',
            rfcEmisor: 'FLE001113KC9',
            rfcReceptor: 'GNO120101AA1',
            subtotal: 1205,
            total: 1397.8,
          },
          ordenesCompra: [{ numero: 'OCGDH34319' }],
          partidas: [
            {
              numeroPartida: 1,
              ordenCompra: 'OCGDH34319',
              codigo: 'CP25AN',
              codigoPDF: 'CP25AN',
              descripcion: 'Producto A',
              unidad: 'Rollo',
              cantidad: 10,
              precioUnitario: 120.5,
              importe: 1205,
              archivoPDF: 'factura1.pdf',
            },
          ],
          resumenInconsistencias: [],
          resumenDuplicados: [],
        },
        {
          estadoDocumental: 'VALIDADO',
          factura: {
            uuid: 'uuid-f2',
            folio: 'F-1002',
            archivoOrigen: 'factura2.xml',
          },
          ordenesCompra: ['OCGDH34320'],
          partidas: [
            {
              numeroPartida: 1,
              ordenCompra: 'OCGDH34320',
              codigo: 'CP12BN',
              descripcion: 'Producto B',
              unidad: 'Rollo',
              cantidad: 5,
              valorUnitario: 200,
              importe: 1000,
              archivoPDF: 'factura2.pdf',
            },
          ],
          resumenInconsistencias: ['Diferencia menor en observación'],
          resumenDuplicados: ['Posible duplicado F-1002'],
        },
      ],
    };

    const result = service.consolidateResponse(payload);

    expect(result.estadoGeneral).toBe('VALIDADO');
    expect(result.facturasCount).toBe(2);
    expect(result.ordenesCompraSet).toEqual(['OCGDH34319', 'OCGDH34320']);
    expect(result.partidas).toHaveLength(2);
    expect(result.partidas[0].facturaUuid).toBe('uuid-f1');
    expect(result.partidas[0].orderNumber).toBe('OCGDH34319');
    expect(result.partidas[1].facturaFolio).toBe('F-1002');
    expect(result.analyses[0]).toMatchObject({
      uuid: 'uuid-f1',
      number: 'F-1001',
      supplierRfc: 'FLE001113KC9',
      receiverRfc: 'GNO120101AA1',
      subtotal: 1205,
      total: 1397.8,
      lines: [
        expect.objectContaining({
          xmlCode: 'CP25AN',
          pdfCode: 'CP25AN',
          quantity: 10,
          unitPrice: 120.5,
          amount: 1205,
        }),
      ],
    });
    expect(result.inconsistencias).toContain('Diferencia menor en observación');
    expect(result.duplicados).toContain('Posible duplicado F-1002');
  });

  it('keeps invoice, purchase order and line fields when arrays are at the response root', () => {
    const result = service.consolidateResponse({
      estadoGeneral: 'DOCUMENTAL_VALIDADO',
      facturas: [{
        factura: {
          uuid: 'uuid-root',
          numero: 'F-ROOT',
          emisor: { nombre: 'Proveedor de prueba', rfc: 'RFC123456ABC' },
        },
      }],
      ordenesCompra: ['GDH34319'],
      partidas: [{
        numeroPartida: 7,
        ordenCompra: 'GDH34319',
        codigo: 'ITEM-7',
        codigoProveedorPDF: 'PROV-7',
        descripcion: 'Descripción raíz',
        cantidad: 3,
        unidad: 'Pieza',
        claveUnidad: 'H87',
        precioUnitario: 12.5,
        importe: 37.5,
      }],
    });

    expect(result.ordenesCompraSet).toEqual(['GDH34319']);
    expect(result.partidas).toHaveLength(1);
    expect(result.partidas[0]).toMatchObject({
      orderNumber: 'GDH34319',
      facturaUuid: 'uuid-root',
      facturaFolio: 'F-ROOT',
      numeroPartida: 7,
      codigo: 'ITEM-7',
      codigoPdf: 'PROV-7',
      codigoProveedorPdf: 'PROV-7',
      descripcion: 'Descripción raíz',
      cantidad: 3,
      unidad: 'Pieza',
      claveUnidad: 'H87',
      valorUnitario: 12.5,
      importe: 37.5,
    });
    expect(result.analyses[0]).toMatchObject({
      uuid: 'uuid-root',
      number: 'F-ROOT',
      supplierName: 'Proveedor de prueba',
      supplierRfc: 'RFC123456ABC',
      orderNumbers: ['GDH34319'],
      lines: [expect.objectContaining({
        lineNumber: 7,
        unitKey: 'H87',
        pdfCode: 'PROV-7',
        amount: 37.5,
      })],
    });
  });

  it('reads the three FA144579 lines from facturas without duplicating OC-contained lines', () => {
    const result = service.consolidateResponse({
      estadoGeneral: 'DOCUMENTAL_VALIDADO',
      facturas: [{
        estadoDocumental: 'DOCUMENTAL_VALIDADO',
        factura: {
          uuid: 'uuid-fa144579',
          numero: 'FA144579',
          emisor: { nombre: 'Proveedor FA', rfc: 'FLE001113KC9' },
        },
        ordenesCompra: [{
          numero: 'GDH34319',
          partidas: [
            { numeroPartida: 1, codigo: 'ITEM-1' },
            { numeroPartida: 2, codigo: 'ITEM-2' },
            { numeroPartida: 3, codigo: 'ITEM-3' },
          ],
        }],
        partidas: [
          {
            numeroPartida: 1,
            codigo: 'ITEM-1',
            codigoPDF: 'PROV-1',
            descripcion: 'Partida uno',
            cantidad: 2,
            unidad: 'Pieza',
            claveUnidad: 'H87',
            precioUnitario: 10,
            importe: 20,
          },
          {
            numeroPartida: 2,
            codigo: 'ITEM-2',
            codigoPDF: 'PROV-2',
            descripcion: 'Partida dos',
            cantidad: 3,
            unidad: 'Pieza',
            claveUnidad: 'H87',
            precioUnitario: 15,
            importe: 45,
          },
          {
            numeroPartida: 3,
            codigo: 'ITEM-3',
            codigoPDF: 'PROV-3',
            descripcion: 'Partida tres',
            cantidad: 4,
            unidad: 'Pieza',
            claveUnidad: 'H87',
            precioUnitario: 20,
            importe: 80,
          },
        ],
      }],
    });

    expect(result.facturasCount).toBe(1);
    expect(result.ordenesCompraSet).toEqual(['GDH34319']);
    expect(result.partidas).toHaveLength(3);
    expect(result.partidas.map((line) => line.numeroPartida)).toEqual([1, 2, 3]);
    expect(result.partidas.every((line) =>
      line.facturaUuid === 'uuid-fa144579' &&
      line.facturaFolio === 'FA144579' &&
      line.orderNumber === 'GDH34319',
    )).toBe(true);
    expect(result.analyses[0]).toMatchObject({
      uuid: 'uuid-fa144579',
      number: 'FA144579',
      supplierRfc: 'FLE001113KC9',
      supplierName: 'Proveedor FA',
      orderNumbers: ['GDH34319'],
      lines: [
        expect.objectContaining({ code: 'ITEM-1', pdfCode: 'PROV-1', quantity: 2, amount: 20 }),
        expect.objectContaining({ code: 'ITEM-2', pdfCode: 'PROV-2', quantity: 3, amount: 45 }),
        expect.objectContaining({ code: 'ITEM-3', pdfCode: 'PROV-3', quantity: 4, amount: 80 }),
      ],
    });
  });

  it('returns an empty controlled consolidation when there are no invoices', () => {
    const result = service.consolidateResponse({
      estadoGeneral: 'DOCUMENTAL_VALIDADO',
      facturas: [],
    });

    expect(result.facturasCount).toBe(0);
    expect(result.analyses).toEqual([]);
    expect(result.partidas).toEqual([]);
    expect(result.ordenesCompraSet).toEqual([]);
  });

  it('does not create comparison lines when invoices have no partidas', () => {
    const result = service.consolidateResponse({
      estadoGeneral: 'DOCUMENTAL_VALIDADO',
      facturas: [{
        factura: { uuid: 'uuid-sin-partidas', numero: 'F-SIN-PARTIDAS' },
        ordenesCompra: [{ numero: 'GDH34319' }],
      }],
    });

    expect(result.facturasCount).toBe(1);
    expect(result.analyses).toHaveLength(1);
    expect(result.analyses[0].lines).toEqual([]);
    expect(result.partidas).toEqual([]);
    expect(result.ordenesCompraSet).toEqual(['GDH34319']);
  });

  it('throws when estadoGeneral is missing', () => {
    expect(() => service.consolidateResponse({ facturas: [] })).toThrow(
      'La respuesta de n8n no incluye estadoGeneral.',
    );
  });

  it('accepts DOCUMENTAL_VALIDADO as a completed documental state', () => {
    const result = service.consolidateResponse({
      estadoGeneral: 'DOCUMENTAL_VALIDADO',
      facturas: [{
        estadoDocumental: 'DOCUMENTAL_VALIDADO',
        factura: { uuid: 'uuid-doc', numero: 'F-300' },
        partidas: [],
      }],
    });

    expect(result.estadoGeneral).toBe('DOCUMENTAL_VALIDADO');
    expect(result.inconsistencias).toEqual([]);
  });

  it('preserves object inconsistencies in inconsistenciasDetalle and formats readable strings without [object Object]', () => {
    const result = service.consolidateResponse({
      estadoGeneral: 'REQUIERE_REVISION',
      facturas: [
        {
          estadoDocumental: 'REQUIERE_REVISION',
          factura: { numero: 'F-200' },
          inconsistencias: [
            { tipo: 'OC_FALTANTE', gravedad: 'alta', mensaje: 'No se encontró OC en el documento' },
          ],
          observaciones: ['Revisar manualmente'],
          partidas: [],
        },
      ],
    });

    expect(result.estadoGeneral).toBe('REQUIERE_REVISION');
    expect(result.inconsistencias).toEqual([
      'Factura F-200: REQUIERE_REVISION',
      'No se encontró OC en el documento',
      'Revisar manualmente',
    ]);
    expect(result.inconsistenciasDetalle).toEqual([
      { tipo: 'OC_FALTANTE', gravedad: 'alta', mensaje: 'No se encontró OC en el documento' },
    ]);
  });
});
