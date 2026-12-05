import { DataSource } from 'typeorm';
import { N8nIntegrationService } from './n8n-integration.service';

describe('N8nIntegrationService purchase-order input', () => {
  const service = new N8nIntegrationService(
    new DataSource({ type: 'postgres', database: 'ganon-test' }),
  );
  const order = {
    netsuiteId: 'ns-order-1',
    orderNumber: 'OC-1001',
    vendorId: 'ns-vendor-1',
    supplierId: '2f6d2e66-d02f-4f2d-9bd6-cba4adfb2240',
    lines: [],
  };

  it('rejects orders without lines instead of saving an incomplete order', async () => {
    await expect(service.syncPurchaseOrder(order)).rejects.toThrow(
      'La orden debe incluir al menos una partida de NetSuite.',
    );
  });

  it('rejects repeated NetSuite line IDs instead of overwriting one line', async () => {
    await expect(
      service.syncPurchaseOrder({
        ...order,
        lines: [
          { lineId: 'same-line', quantity: 1 },
          { lineId: 'same-line', quantity: 2 },
        ],
      }),
    ).rejects.toThrow('El ID de NetSuite de la partida 2 está repetido.');
  });
});


describe('N8nIntegrationService syncPurchaseOrder – TypeORM UPDATE RETURNING tuple', () => {
  it('extracts internal UUID from TypeORM [rows, affectedCount] tuple on UPDATE and never passes undefined purchase_order_id', async () => {
    const supplierId = '11111111-1111-4111-8111-111111111111';
    const orderUuid = '22222222-2222-4222-8222-222222222222';
    const insertedLineParams: unknown[][] = [];

    const manager = {
      query: async (sql: string, params?: unknown[]) => {
        if (sql.includes('suppliers')) {
          return [{ id: supplierId, netsuite_vendor_id: '992', name: 'Proveedor Test', active: true }];
        }
        if (sql.includes('pg_advisory_xact_lock')) {
          return [];
        }
        if (sql.includes('FROM public.purchase_orders')) {
          return [{ id: orderUuid, supplier_id: supplierId, po_number: 'OCGDH33017', netsuite_internal_id: '992|OCGDH33017' }];
        }
        if (sql.includes('UPDATE public.purchase_orders')) {
          // Simulate TypeORM UPDATE ... RETURNING tuple: [rows, affectedCount]
          return [[{ id: orderUuid, supplier_id: supplierId }], 1];
        }
        if (sql.includes('INSERT INTO purchase_order_lines')) {
          insertedLineParams.push(params ?? []);
          return [];
        }
        if (sql.includes('SELECT id, netsuite_line_id')) return [];
        if (sql.includes('FROM purchase_order_lines')) {
          return [{ ordered_count: '1', received_count: '0', missing_received_count: '0', total_ordered: '10', total_received: '0' }];
        }
        return [];
      },
    };

    const dataSource = {
      transaction: async (cb: (m: typeof manager) => Promise<unknown>) => cb(manager),
    };

    const service = new N8nIntegrationService(dataSource as never);
    const result = await service.syncPurchaseOrder({
      netsuiteId: '992|OCGDH33017',
      orderNumber: 'OCGDH33017',
      supplierId,
      vendorId: '992',
      total: 1000,
      currency: 'MXN',
      lines: [
        {
          lineId: '1',
          lineNumber: 1,
          itemId: 'ITEM-1',
          itemName: 'Producto 1',
          quantityOrdered: 10,
          quantityReceived: 0,
          unitPrice: 100,
          amount: 1000,
        },
      ],
    });

    expect(insertedLineParams.length).toBe(1);
    expect(insertedLineParams[0][0]).toBe(orderUuid);
    expect(insertedLineParams[0][0]).not.toBeUndefined();
  });
});


describe('N8nIntegrationService syncPurchaseOrder – legacy netsuite_internal_id reuse', () => {
  it('reuses canonical OC by supplier_id + po_number when netsuite_internal_id is legacy (e.g. OCGDH33788) and updates without duplicating', async () => {
    const supplierId = '11111111-1111-4111-8111-111111111111';
    const orderUuid = '33333333-3333-4333-8333-333333333333';
    let insertOrderCalled = false;

    const manager = {
      query: async (sql: string) => {
        if (sql.includes('suppliers')) {
          return [{ id: supplierId, netsuite_vendor_id: '992', name: 'Flexico', active: true }];
        }
        if (sql.includes('pg_advisory_xact_lock')) return [];
        if (sql.includes('FROM public.purchase_orders')) {
          return [{ id: orderUuid, supplier_id: supplierId, po_number: 'OCGDH33788', netsuite_internal_id: 'OCGDH33788' }];
        }
        if (sql.includes('INSERT INTO public.purchase_orders')) {
          insertOrderCalled = true;
          return [];
        }
        if (sql.includes('UPDATE public.purchase_orders')) {
          return [[{ id: orderUuid, supplier_id: supplierId }], 1];
        }
        if (sql.includes('INSERT INTO purchase_order_lines')) return [];
        if (sql.includes('SELECT id, netsuite_line_id')) return [];
        if (sql.includes('FROM purchase_order_lines')) {
          return [{ ordered_count: '1', received_count: '1', missing_received_count: '0', total_ordered: '100', total_received: '84' }];
        }
        return [];
      },
    };

    const dataSource = { transaction: async (cb: (m: typeof manager) => Promise<unknown>) => cb(manager) };
    const service = new N8nIntegrationService(dataSource as never);
    const result = await service.syncPurchaseOrder({
      netsuiteId: '992|OCGDH33788',
      orderNumber: 'OCGDH33788',
      supplierId,
      vendorId: '992',
      total: 8700,
      currency: 'MXN',
      lines: [{ lineId: 'SYN-1', lineNumber: 1, itemId: 'CP19BN', itemName: 'CP19BN', quantityOrdered: 100, quantityReceived: 84, unitPrice: 87, amount: 8700 }],
    });

    expect(insertOrderCalled).toBe(false);
    expect(result).toBeDefined();
  });

  it('maps Pending Bill / Pending Billing to received_pending_billing and updates over-received line quantities without capping', async () => {
    const queries: Array<{ sql: string; params: unknown[] }> = [];
    const manager = {
      query: async (sql: string, params: unknown[] = []) => {
        queries.push({ sql: sql.trim(), params });
        if (sql.includes('FROM public.purchase_orders po')) {
          return [{ id: 'po-33788', po_number: 'OCGDH33788' }];
        }
        if (sql.includes('FROM public.purchase_order_lines')) {
          return [{ id: 'line-cp19bn' }];
        }
        return [];
      },
    };
    const dataSource = { transaction: async (cb: (m: typeof manager) => Promise<unknown>) => cb(manager) };
    const service = new N8nIntegrationService(dataSource as never);

    const res = await service.updatePurchaseOrderStatuses({
      orders: [
        {
          vendorId: '992',
          orderNumber: 'OCGDH33788',
          status: 'Pending Billing',
          lines: [{ itemId: 'CP19BN', quantityReceived: 104 }],
        },
      ],
    });

    expect(res.updated).toBe(1);
    expect(res.results).toEqual([
      {
        vendorId: '992',
        orderNumber: 'OCGDH33788',
        status: 'received_pending_billing',
        updated: true,
        linesUpdated: 1,
        linesSkipped: 0,
      },
    ]);
    const qtyUpdate = queries.find((q) => q.sql.includes('UPDATE public.purchase_order_lines'));
    expect(qtyUpdate?.params).toEqual(['line-cp19bn', 104]);
  });

  it('maps Pending Billing/Partially Received to partially_received', async () => {
    const manager = {
      query: async (sql: string) => {
        if (sql.includes('FROM public.purchase_orders po')) {
          return [{ id: 'po-1', po_number: 'OCGDH34000' }];
        }
        return [];
      },
    };
    const dataSource = { transaction: async (cb: (m: typeof manager) => Promise<unknown>) => cb(manager) };
    const service = new N8nIntegrationService(dataSource as never);

    const res = await service.updatePurchaseOrderStatuses({
      orders: [{ vendorId: '992', orderNumber: 'OCGDH34000', status: 'Pending Billing/Partially Received' }],
    });

    expect(res.results).toEqual([
      { vendorId: '992', orderNumber: 'OCGDH34000', status: 'partially_received', updated: true },
    ]);
  });

  it('reports skippedDetails with ambiguous_multiple_lines when duplicate lines exist', async () => {
    const manager = {
      query: async (sql: string) => {
        if (sql.includes('FROM public.purchase_orders po')) {
          return [{ id: 'po-33788', po_number: 'OCGDH33788' }];
        }
        if (sql.includes('FROM public.purchase_order_lines')) {
          return [{ id: 'line-1' }, { id: 'line-2' }];
        }
        return [];
      },
    };
    const dataSource = { transaction: async (cb: (m: typeof manager) => Promise<unknown>) => cb(manager) };
    const service = new N8nIntegrationService(dataSource as never);

    const res = await service.updatePurchaseOrderStatuses({
      orders: [
        {
          vendorId: '992',
          orderNumber: 'OCGDH33788',
          status: 'Pending Billing',
          lines: [{ itemId: 'CP19BN', quantityReceived: 104 }],
        },
      ],
    });

    expect(res.results).toEqual([
      {
        vendorId: '992',
        orderNumber: 'OCGDH33788',
        status: 'received_pending_billing',
        updated: true,
        linesUpdated: 0,
        linesSkipped: 1,
        skippedDetails: [{ itemId: 'CP19BN', reason: 'ambiguous_multiple_lines', matchCount: 2 }],
      },
    ]);
  });

  it('reuses existing SYN- line UUID when quantityReceived changes and item_id is NULL (idempotent)', async () => {
    let lineInserts = 0;
    let lineUpdates = 0;
    const manager = {
      query: async (sql: string) => {
        if (sql.includes('FROM suppliers')) {
          return [{ id: 'b2c3d4e5-f6a7-4890-b123-456789abcdef', rfc: 'FLX010101AAA', netsuite_vendor_id: '992' }];
        }
        if (sql.includes('FROM public.purchase_orders')) {
          return [{ id: 'po-33788', po_number: 'OCGDH33788', netsuite_internal_id: 'OCGDH33788' }];
        }
        if (sql.includes('RETURNING id, supplier_id')) {
          return [[{ id: 'po-33788', supplier_id: 'b2c3d4e5-f6a7-4890-b123-456789abcdef' }], 1];
        }
        if (sql.includes('SELECT id, netsuite_line_id') && sql.includes('FROM purchase_order_lines')) {
          return [{ id: 'existing-line-uuid', netsuite_line_id: 'SYN-OLD-HASH' }];
        }
        if (sql.includes('UPDATE purchase_order_lines')) {
          lineUpdates += 1;
          return [];
        }
        if (sql.includes('INSERT INTO purchase_order_lines')) {
          lineInserts += 1;
          return [];
        }
        if (sql.includes('SELECT id, netsuite_line_id')) return [];
        if (sql.includes('FROM purchase_order_lines')) {
          return [{ ordered_count: '1', received_count: '1', missing_received_count: '0', total_ordered: '100', total_received: '90' }];
        }
        return [];
      },
    };
    const dataSource = { transaction: async (cb: (m: typeof manager) => Promise<unknown>) => cb(manager) };
    const service = new N8nIntegrationService(dataSource as never);

    const payload = {
      netsuiteId: '992|OCGDH33788',
      orderNumber: 'OCGDH33788',
      supplierId: 'b2c3d4e5-f6a7-4890-b123-456789abcdef',
      vendorId: '992',
      total: 8700,
      currency: 'MXN',
      lines: [{ lineId: 'SYN-NEW-HASH', lineNumber: 1, itemId: 'CP19BN', itemName: 'CP : CP19BN', quantityOrdered: 100, quantityReceived: 90, unitPrice: 87, amount: 8700 }],
    };

    await service.syncPurchaseOrder(payload);
    await service.syncPurchaseOrder({ ...payload, lines: [{ ...payload.lines[0], lineId: 'SYN-ANOTHER-HASH', quantityReceived: 95 }] });

    expect(lineInserts).toBe(0);
    expect(lineUpdates).toBe(2);
  });

  it('throws PURCHASE_ORDER_LINE_IDENTITY_CONFLICT when multiple equivalent lines exist', async () => {
    const manager = {
      query: async (sql: string) => {
        if (sql.includes('FROM suppliers')) {
          return [{ id: 'b2c3d4e5-f6a7-4890-b123-456789abcdef', rfc: 'FLX010101AAA', netsuite_vendor_id: '992' }];
        }
        if (sql.includes('FROM public.purchase_orders')) {
          return [{ id: 'po-33788', po_number: 'OCGDH33788', netsuite_internal_id: 'OCGDH33788' }];
        }
        if (sql.includes('RETURNING id, supplier_id')) {
          return [[{ id: 'po-33788', supplier_id: 'b2c3d4e5-f6a7-4890-b123-456789abcdef' }], 1];
        }
        if (sql.includes('SELECT id, netsuite_line_id') && sql.includes('FROM purchase_order_lines')) {
          return [{ id: 'l1', netsuite_line_id: 'SYN-1' }, { id: 'l2', netsuite_line_id: 'SYN-2' }];
        }
        return [];
      },
    };
    const dataSource = { transaction: async (cb: (m: typeof manager) => Promise<unknown>) => cb(manager) };
    const service = new N8nIntegrationService(dataSource as never);

    await expect(
      service.syncPurchaseOrder({
        netsuiteId: '992|OCGDH33788',
        orderNumber: 'OCGDH33788',
        supplierId: 'b2c3d4e5-f6a7-4890-b123-456789abcdef',
        vendorId: '992',
        total: 8700,
        currency: 'MXN',
        lines: [{ lineId: 'SYN-NEW', lineNumber: 1, itemId: 'CP19BN', itemName: 'CP19BN', quantityOrdered: 100, quantityReceived: 90, unitPrice: 87, amount: 8700 }],
      }),
    ).rejects.toThrow('Hay varias partidas equivalentes en la misma orden de compra');
  });
});
