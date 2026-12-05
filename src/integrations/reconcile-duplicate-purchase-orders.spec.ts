import {
  areLinesEquivalent,
  isSynLineMatch,
  pickCanonicalOrder,
} from '../../scripts/reconcile-duplicate-purchase-orders.mjs';

describe('Reconcile duplicate purchase orders – unit & regression', () => {
  it('detects identical lines without summing quantities', () => {
    const canon = {
      netsuite_line_id: 'SYN-5787a370',
      item_id: 'ITEM-1',
      item_name: 'Bolsa Flexico',
      unit: 'PZA',
      quantity_ordered: '100.0000',
      quantity_received: '0.0000',
      unit_price: '12.5000',
      amount: '1250.0000',
    };
    const dup = {
      netsuite_line_id: 'SYN-5787a370',
      item_id: 'item-1',
      item_name: 'Bolsa  Flexico ',
      unit: 'pza',
      quantity_ordered: 100,
      quantity_received: 0,
      unit_price: 12.5,
      amount: 1250,
    };
    expect(areLinesEquivalent(canon, dup)).toBe(true);
  });

  it('flags different quantities as a conflict instead of merging', () => {
    const canon = {
      netsuite_line_id: 'SYN-5787a370',
      item_id: 'ITEM-1',
      item_name: 'Bolsa Flexico',
      unit: 'PZA',
      quantity_ordered: 100,
      quantity_received: 20,
      unit_price: 12.5,
      amount: 1250,
    };
    const dup = {
      ...canon,
      quantity_ordered: 120,
    };
    expect(areLinesEquivalent(canon, dup)).toBe(false);
  });

  it('matches lines with different SYN- identifiers when item and line_number match', () => {
    const a = { netsuite_line_id: 'SYN-aaa111', item_id: 'ITEM-1', item_name: 'Bolsa', line_number: 1 };
    const b = { netsuite_line_id: 'SYN-bbb222', item_id: 'ITEM-1', item_name: 'Bolsa', line_number: 1 };
    expect(isSynLineMatch(a, b)).toBe(true);
  });

  it('picks canonical order prioritizing existing FK references, then pipe format, then oldest', () => {
    const rows = [
      { id: 'ord-1', netsuite_internal_id: 'OCGDH33017', created_at: '2026-01-01T00:00:00Z' },
      { id: 'ord-2', netsuite_internal_id: '992|OCGDH33017', created_at: '2026-01-02T00:00:00Z' },
    ];
    expect(pickCanonicalOrder(rows, new Map([['ord-1', 3], ['ord-2', 0]])).id).toBe('ord-1');
    expect(pickCanonicalOrder(rows, new Map([['ord-1', 0], ['ord-2', 0]])).id).toBe('ord-2');
  });
});

import {
  indexNetSuite9541,
  resolveLineWithNetSuiteEvidence,
} from '../../scripts/reconcile-duplicate-purchase-orders.mjs';

describe('Reconcile duplicate purchase orders – description & NetSuite 9541 evidence', () => {
  it('treats lines with different descriptions as non-equivalent', () => {
    const a = {
      item_id: 'ITEM-1',
      item_name: 'Bolsa',
      description: 'Bolsa roja',
      unit: 'PZA',
      quantity_ordered: 100,
      quantity_received: 0,
      unit_price: 10,
      amount: 1000,
    };
    const b = { ...a, description: 'Bolsa azul' };
    expect(areLinesEquivalent(a, b)).toBe(false);
  });

  it('resolves quantity conflict when unequivocal NetSuite 9541 JSON evidence matches (real Spanish format)', () => {
    const nsIndex = indexNetSuite9541([
      {
        'ID interno': '16250000',
        'Orden de compra': 'OCGDH33788',
        Proveedor: 'FLEXICO S DE RL DE CV',
        Artículo: 'CP19BN',
        Descripción: 'producto prueba',
        'Cantidad Ordenada': '100',
        Unidades: 'Pieza',
        'Importe Ordenado': '8700.00',
        'Cantidad Recibida': '84',
      },
    ]);
    const res = resolveLineWithNetSuiteEvidence(nsIndex, '992', 'OCGDH33788', {
      item_id: 'CP19BN',
      item_name: 'CP19BN',
      netsuite_line_id: 'SYN-123',
    });
    expect(res.reason).toBe('MATCHED_9541');
    expect(res.resolved?.quantityOrdered).toBe(100);
    expect(res.resolved?.quantityReceived).toBe(84);

    const missing = resolveLineWithNetSuiteEvidence(nsIndex, '992', 'OCGDH99999', { item_id: 'CP19BN' });
    expect(missing.resolved).toBeNull();
    expect(missing.reason).toContain('NOT_FOUND_IN_NETSUITE');
  });
});

import { indexNetSuite9693 } from '../../scripts/reconcile-duplicate-purchase-orders.mjs';

describe('Reconcile duplicate purchase orders – NetSuite 9693 full evidence', () => {
  it('resolves the 3 Flexico (992) cases including quantityReceived > quantityOrdered and rejects contradictions', () => {
    const ns9693 = indexNetSuite9693([
      { 'ID Proveedor': '992', 'ID interno': '16476580', 'ID de línea': '8', 'Orden de compra': 'OCGDH33580', Artículo: 'P : P14B', 'Cantidad Ordenada': '630', 'Cantidad Recibida': '631', 'Cantidad Pendiente por Recibir': '0', 'Estado general OC': 'Recibida', Cerrado: false },
      { 'ID Proveedor': '992', 'ID interno': '16838026', 'ID de línea': '2', 'Orden de compra': 'OCGDH34373', Artículo: 'CJR1002', 'Cantidad Ordenada': '10000', 'Cantidad Recibida': '10600', 'Cantidad Pendiente por Recibir': '0', 'Estado general OC': 'Recibida', Cerrado: false },
      { 'ID Proveedor': '992', 'ID interno': '16945318', 'ID de línea': '1', 'Orden de compra': 'OCGDH34591', Artículo: 'ESPX77', 'Cantidad Ordenada': '8000', 'Cantidad Recibida': '8750', 'Cantidad Pendiente por Recibir': '0', 'Estado general OC': 'Recibida', Cerrado: false },
    ]);

    const r1 = resolveLineWithNetSuiteEvidence(null, '992', 'OCGDH33580', { item_id: 'P : P14B' }, ns9693);
    expect(r1.reason).toBe('MATCHED_9693');
    expect(r1.resolved?.quantityOrdered).toBe(630);
    expect(r1.resolved?.quantityReceived).toBe(631);

    const r2 = resolveLineWithNetSuiteEvidence(null, '992', 'OCGDH34373', { item_id: 'CJR1002' }, ns9693);
    expect(r2.reason).toBe('MATCHED_9693');
    expect(r2.resolved?.quantityReceived).toBe(10600);

    const r3 = resolveLineWithNetSuiteEvidence(null, '992', 'OCGDH34591', { item_id: 'ESPX77' }, ns9693);
    expect(r3.reason).toBe('MATCHED_9693');
    expect(r3.resolved?.quantityReceived).toBe(8750);

    // Different supplier must not match
    const wrongVendor = resolveLineWithNetSuiteEvidence(null, '999', 'OCGDH33580', { item_id: 'P : P14B' }, ns9693);
    expect(wrongVendor.resolved).toBeNull();

    // Contradiction between 9541 and 9693 must not auto-resolve
    const ns9541 = indexNetSuite9541([
      { 'Orden de compra': 'OCGDH33580', Artículo: 'P : P14B', 'Cantidad Ordenada': '630', 'Cantidad Recibida': '500' },
    ]);
    const contra = resolveLineWithNetSuiteEvidence(ns9541, '992', 'OCGDH33580', { item_id: 'P : P14B' }, ns9693);
    expect(contra.resolved).toBeNull();
    expect(contra.reason).toContain('CONTRADICTION_BETWEEN_9541_AND_9693');
  });
});
