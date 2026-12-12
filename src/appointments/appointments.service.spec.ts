import { jest } from '@jest/globals';
import { ConfigService } from '@nestjs/config';
import { DataSource, EntityManager } from 'typeorm';
import { PortalAuthUser } from '../auth/auth.types';
import { AppointmentsService } from './appointments.service';

function makeDocumentAnalysis(quantity: string | number = '10') {
  const amount = Number(quantity) * 10;
  return {
    estadoGeneral: 'VALIDADO',
    siguienteEtapa: 'CONFIRMAR',
    facturasCount: 1,
    ordenesCompraSet: ['OC-100'],
    partidas: [],
    analyses: [{
      uuid: 'uuid-1',
      number: 'F-1',
      supplierRfc: 'FLE001113KC9',
      receiverRfc: 'GNO120101AA1',
      orderNumbers: [],
      subtotal: String(amount),
      total: String(amount * 1.16),
      lines: [{
        orderNumber: 'OC-100',
        code: 'SKU-1',
        xmlCode: 'SKU-1',
        pdfCode: '',
        description: 'Producto 1',
        xmlDescription: 'Producto 1',
        pdfDescription: '',
        quantity,
        unit: 'PZA',
        unitPrice: '10',
        amount: Number.isFinite(amount) ? String(amount) : 'not-a-number',
        invoiceUuid: 'uuid-1',
        invoiceNumber: 'F-1',
        fileName: 'f1.xml',
      }],
    }],
    inconsistencias: [],
    inconsistenciasDetalle: [],
    duplicados: [],
    raw: {},
  };
}

function createValidationManager(options: {
  quantityOrdered?: string;
  physicalDelivered?: string;
  committedQuantity?: number;
  updateResult?: unknown[];
  duplicateRows?: unknown[];
  includeSecondOrder?: boolean;
  includeSecondLine?: boolean;
} = {}) {
  const committedQuantity = options.committedQuantity || 0;
  const manager = {
    query: jest.fn().mockImplementation((query: unknown) => {
      const sql = String(query);
      if (sql.includes('FROM purchase_orders po')) {
        return [{
          order_number: 'OC-100',
          po_supplier_id: 'f628b198-e7b2-46c1-b075-275e777ecf12',
          line_id: 'line-1',
          line_number: 1,
          item_name: 'SKU-1',
          description: 'Producto 1',
          unit: 'PZA',
          unit_price: '10',
          amount: '1000',
          quantity_ordered: options.quantityOrdered || '100',
          physical_delivered: options.physicalDelivered || '0',
        }, ...(options.includeSecondLine ? [{
          order_number: 'OC-100',
          po_supplier_id: 'f628b198-e7b2-46c1-b075-275e777ecf12',
          line_id: 'line-2',
          line_number: 2,
          item_name: 'SKU-1',
          description: 'Producto 1 repetido',
          unit: 'PZA',
          unit_price: '10',
          amount: '1000',
          quantity_ordered: options.quantityOrdered || '100',
          physical_delivered: options.physicalDelivered || '0',
        }] : []), ...(options.includeSecondOrder ? [{
          order_number: 'OC-200',
          po_supplier_id: 'f628b198-e7b2-46c1-b075-275e777ecf12',
          line_id: 'line-2',
          line_number: 2,
          item_name: 'SKU-2',
          description: 'Producto 2',
          unit: 'PZA',
          unit_price: '20',
          amount: '2000',
          quantity_ordered: '100',
          physical_delivered: '0',
        }] : [])];
      }
      if (sql.includes("validation_result->'documentedLinesByOrder'")) {
        return committedQuantity
          ? [{ documented_lines: { 'OC-100': [{ lineId: 'line-1', documentedQty: committedQuantity }] } }]
          : [];
      }
      if (sql.includes('SELECT rfc FROM suppliers')) return [{ rfc: 'FLE001113KC9' }];
      if (sql.includes('FROM supplier_item_code_equivalences')) return [];
      if (sql.includes('pg_advisory_xact_lock')) return [];
      if (sql.includes('FROM portal_appointment_invoice_identities')) return options.duplicateRows || [];
      if (sql.includes('INSERT INTO portal_appointment_invoice_identities')) return [{ id: 'identity-1' }];
      if (sql.includes('UPDATE portal_appointment_bookings')) {
        return options.updateResult || [[{ id: 'booking-1' }], 1];
      }
      if (sql.includes('SELECT COUNT(*)')) return [{ count: 0 }];
      return [];
    }),
  };
  return manager;
}

describe('AppointmentsService', () => {
  const supplierId = 'f628b198-e7b2-46c1-b075-275e777ecf12';
  const bookingId = 'b876aa54-673c-45ab-8c63-c06c267120d6';
  const user = { role: 'provider', supplierId } as PortalAuthUser;
  const dataSource = {
    query: jest.fn(),
    transaction: jest.fn(),
  };
  let service: AppointmentsService;

  beforeEach(() => {
    jest.clearAllMocks();
    service = new AppointmentsService(
      dataSource as unknown as DataSource,
      { get: () => undefined } as unknown as ConfigService,
    );
  });

  it('includes commitment-date changes in staff notifications and supports marking them read', async () => {
    const notificationUser = {
      id: 'buyer-test',
      subject: 'buyer-test-subject',
      name: 'Comprador de prueba',
      email: 'buyer@example.test',
      role: 'buyer',
      supplierId: null,
      notificationAudience: 'buyer',
    } as PortalAuthUser;

    const notificationId = '11111111-1111-4111-8111-111111111111';

    dataSource.query.mockReset();

    dataSource.query
      .mockResolvedValueOnce([{
        id: notificationId,
        recipient_role: 'buyer',
        title: 'Cambio de fecha compromiso',
        notification_source: 'commitment',
        read_at: null,
      }])
      .mockResolvedValueOnce([{ id: notificationId }]);

    try {
      await expect(service.notifications(notificationUser))
        .resolves.toEqual([
          expect.objectContaining({
            title: 'Cambio de fecha compromiso',
          }),
        ]);

      expect(dataSource.query).toHaveBeenCalledWith(
        expect.stringContaining('purchase_order_commitment_date_notifications'),
        ['buyer', null, 'buyer-test-subject', true],
      );

      await expect(
        service.markNotificationRead(notificationUser, notificationId),
      ).resolves.toEqual({ read: true });

      expect(dataSource.query).toHaveBeenCalledWith(
        expect.stringContaining('INSERT INTO portal_notification_user_reads'),
        ['buyer', null, 'buyer-test-subject', true, notificationId],
      );
    } finally {
      dataSource.query.mockReset();
    }
  });

it('explains when appointment-history migrations are missing', async () => {
    dataSource.query.mockRejectedValue({
      driverError: { code: '42P01' },
    });

    await expect(service.activity(user))
      .rejects.toThrow('20261201_add_appointment_activity.sql');
  });

  it('rejects invalid dates and unavailable business hours before querying the database', async () => {
    await expect(
      service.reserve(user, {
        date: '2030-02-31',
        time: '10:00',
        orderNumbers: ['OC-1'],
      }),
    ).rejects.toThrow('Selecciona una fecha válida.');

    await expect(
      service.reserve(user, {
        date: '2030-10-13',
        time: '10:00',
        orderNumbers: ['OC-1'],
      }),
    ).rejects.toThrow('Selecciona un horario de atención válido.');

    expect(dataSource.query).not.toHaveBeenCalled();
  });

  it('allows reservations without manual purchase order line selections (automatic document identification)', async () => {
    dataSource.query
      .mockResolvedValueOnce([{ po_number: 'OC-1' }])
      .mockResolvedValueOnce([]);
    const manager = {
      query: jest.fn().mockImplementation((sql: string) => {
        if (sql.includes('FROM purchase_orders po')) return [{ po_number: 'OC-1', status: 'pending' }];
        if (sql.includes('INSERT INTO portal_appointment_bookings')) return [{ id: 'booking-auto-1', expires_at: '2030-10-15T10:08:00Z' }];
        return [];
      }),
    };
    dataSource.transaction.mockImplementationOnce((cb: (m: typeof manager) => unknown) => cb(manager));

    const res = await service.reserve(user, {
      date: '2030-10-15',
      time: '10:00',
      orderNumbers: ['OC-1'],
    });
    expect(res.id).toBe('booking-auto-1');
  });

  it('allows cancelling an expired appointment that is still in document review', async () => {
    const manager = {
      query: jest.fn().mockImplementation((query: unknown) => {
        const sql = String(query);
        if (sql.includes('FOR UPDATE')) {
          return [{
            id: bookingId,
            supplier_id: supplierId,
            order_numbers: ['OC-1'],
            previous_date: '2026-12-01',
            previous_time: '15:00:00',
            status: 'pending_document_review',
          }];
        }
        if (sql.includes('UPDATE portal_appointment_bookings')) return [{ id: bookingId }];
        if (sql.includes('SELECT name FROM suppliers')) return [{ name: 'Proveedor Uno' }];
        return [];
      }),
    };
    dataSource.transaction.mockImplementation(async (operation) =>
      operation(manager as unknown as EntityManager),
    );

    await expect(service.cancel(user, bookingId)).resolves.toEqual({ cancelled: true });
    expect(manager.query.mock.calls[1][0]).toContain(
      "status IN ('reserved', 'pending_document_validation', 'pending_document_review', 'validation_error')",
    );
  });

  it('reserves one shared slot for multiple orders under deterministic order locks', async () => {
    const expiresAt = '2030-10-14T16:08:00.000Z';
    const lineIdOne = 'da747f42-443d-4c7c-8870-084063dc48fb';
    const lineIdTwo = '8a36031e-926d-4eae-a986-c55d345121f5';
    const manager = { query: jest.fn() };
    manager.query
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        { po_number: 'OC-1', status: 'pending' },
        { po_number: 'OC-2', status: 'pending' },
      ])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ id: 'reservation-id', expires_at: expiresAt }]);
    dataSource.query.mockResolvedValueOnce([
      { po_number: 'OC-2' },
      { po_number: 'OC-1' },
    ]).mockResolvedValueOnce([
      { order_number: 'OC-1', line_id: lineIdOne },
      { order_number: 'OC-2', line_id: lineIdTwo },
    ]);
    dataSource.transaction.mockImplementation(async (operation) =>
      operation(manager as unknown as EntityManager),
    );

    await expect(
      service.reserve(user, {
        date: '2030-10-15',
        time: '10:00',
        orderNumbers: ['OC-2', 'OC-1'],
        selectedLineIdsByOrder: {
          'OC-2': [lineIdTwo],
          'OC-1': [lineIdOne],
        },
      }),
    ).resolves.toEqual({ id: 'reservation-id', expiresAt });

    expect(manager.query).toHaveBeenNthCalledWith(
      2,
      expect.stringContaining('pg_advisory_xact_lock'),
      [supplierId, 'OC-1'],
    );
    expect(manager.query).toHaveBeenNthCalledWith(
      3,
      expect.stringContaining('pg_advisory_xact_lock'),
      [supplierId, 'OC-2'],
    );
    expect(manager.query).toHaveBeenNthCalledWith(
      4,
      expect.stringContaining('FOR UPDATE'),
      [supplierId, ['OC-2', 'OC-1']],
    );
    expect(manager.query).toHaveBeenLastCalledWith(
      expect.stringContaining('INSERT INTO portal_appointment_bookings'),
      expect.arrayContaining([
        supplierId,
        ['OC-2', 'OC-1'],
        '2030-10-15',
        '10:00',
        JSON.stringify({ 'OC-2': [lineIdTwo], 'OC-1': [lineIdOne] }),
      ]),
    );
  });

  it('rejects a selected purchase order line that belongs to another order', async () => {
    const lineId = 'da747f42-443d-4c7c-8870-084063dc48fb';
    dataSource.query.mockResolvedValueOnce([{ po_number: 'OC-1' }])
      .mockResolvedValueOnce([{ order_number: 'OC-2', line_id: lineId }]);

    await expect(
      service.reserve(user, {
        date: '2030-10-15',
        time: '10:00',
        orderNumbers: ['OC-1'],
        selectedLineIdsByOrder: { 'OC-1': [lineId] },
      }),
    ).rejects.toThrow('Una o más partidas seleccionadas no pertenecen a la orden OC-1.');
    expect(dataSource.transaction).not.toHaveBeenCalled();
  });

  it('does not save prereceipt quantities for a line that was not selected', async () => {
    dataSource.query.mockResolvedValueOnce([{
      supplier_id: supplierId,
      order_numbers: ['OC-1'],
      validation_result: {
        selectedLineIdsByOrder: { 'OC-1': ['selected-line'] },
      },
      status: 'confirmed',
    }]);

    await expect(
      service.saveReceipt(
        { role: 'cedis' } as PortalAuthUser,
        bookingId,
        'OC-1',
        {
          oc: 'OC-1',
          status: 'Liberado para CEDIS',
          code: 'PRE-OC-1-001',
          lines: [{ lineId: 'unselected-line', deliveredQty: 1 }],
          qualityLines: [{ lineId: 'unselected-line', acceptedQty: 1 }],
        },
      ),
    ).rejects.toThrow(
      'El prerecibo incluye partidas que no fueron seleccionadas para esta cita.',
    );
    expect(dataSource.query).toHaveBeenCalledTimes(1);
  });

  it('does not reserve an order that already has an active booking', async () => {
    const manager = { query: jest.fn() };
    manager.query
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ po_number: 'OC-1', status: 'pending' }])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ order_number: 'OC-1' }]);
    const lineId = 'da747f42-443d-4c7c-8870-084063dc48fb';
    dataSource.query.mockResolvedValueOnce([{ po_number: 'OC-1' }])
      .mockResolvedValueOnce([{ order_number: 'OC-1', line_id: lineId }]);
    dataSource.transaction.mockImplementation(async (operation) =>
      operation(manager as unknown as EntityManager),
    );

    await expect(
      service.reserve(user, {
        date: '2030-10-15',
        time: '10:00',
        orderNumbers: ['OC-1'],
        selectedLineIdsByOrder: { 'OC-1': [lineId] },
      }),
    ).rejects.toThrow('La orden OC-1 ya tiene una cita o una solicitud en curso.');

    expect(manager.query).toHaveBeenCalledTimes(5);
    expect(manager.query.mock.calls.some(([query]) =>
      String(query).includes('INSERT INTO portal_appointment_bookings'),
    )).toBe(false);
  });

  it.each(['closed', 'delivered', 'received_pending_billing'])(
    'rejects a new reservation when the order is %s in NetSuite',
    async (status) => {
      const lineId = 'da747f42-443d-4c7c-8870-084063dc48fb';
      const manager = { query: jest.fn() };
      manager.query
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([{ po_number: 'OC-1', status }]);
      dataSource.query
        .mockResolvedValueOnce([{ po_number: 'OC-1' }])
        .mockResolvedValueOnce([{ order_number: 'OC-1', line_id: lineId }]);
      dataSource.transaction.mockImplementation(async (operation) =>
        operation(manager as unknown as EntityManager),
      );

      await expect(
        service.reserve(user, {
          date: '2030-10-15',
          time: '10:00',
          orderNumbers: ['OC-1'],
          selectedLineIdsByOrder: { 'OC-1': [lineId] },
        }),
      ).rejects.toThrow('está cerrada o entregada y no admite nuevas citas.');
      expect(manager.query).toHaveBeenCalledTimes(3);
      expect(manager.query.mock.calls.some(([query]) =>
        String(query).includes('INSERT INTO portal_appointment_bookings'),
      )).toBe(false);
    },
  );

  it('reschedules a confirmed appointment into an available future slot and creates staff notifications', async () => {
    const manager = { query: jest.fn() };
    manager.query
      .mockResolvedValueOnce([{
        id: bookingId,
        supplier_id: supplierId,
        order_numbers: ['OC-1'],
        previous_date: '2030-10-15',
        previous_time: '10:00:00',
        status: 'confirmed',
      }])
      .mockResolvedValueOnce([{ is_future: true }])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ name: 'Proveedor Uno' }])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([]);
    dataSource.transaction.mockImplementation(async (operation) =>
      operation(manager as unknown as EntityManager),
    );

    await expect(
      service.reschedule(user, bookingId, {
        date: '2030-10-16',
        time: '11:00',
        reason: 'Cambio logístico',
      }),
    ).resolves.toEqual({ rescheduled: true, date: '2030-10-16', time: '11:00' });

    expect(manager.query).toHaveBeenCalledWith(
      expect.stringContaining('SET appointment_date = $2::date'),
      [bookingId, '2030-10-16', '11:00'],
    );
    expect(
      manager.query.mock.calls
        .filter(([query]) =>
          String(query).includes('INSERT INTO portal_appointment_notifications'),
        )
        .map(([, params]) => params[2])
        .sort(),
    ).toEqual(['admin', 'buyer', 'cedis', 'provider']);
  });

  it('rejects a reschedule when the requested slot is occupied', async () => {
    const manager = { query: jest.fn() };
    manager.query
      .mockResolvedValueOnce([{
        id: bookingId,
        supplier_id: supplierId,
        order_numbers: ['OC-1'],
        previous_date: '2030-10-15',
        previous_time: '10:00:00',
        status: 'confirmed',
      }])
      .mockResolvedValueOnce([{ is_future: true }])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ id: 'another-booking' }])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ name: 'Proveedor Uno' }])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([]);
    dataSource.transaction.mockImplementation(async (operation) =>
      operation(manager as unknown as EntityManager),
    );

    await expect(
      service.reschedule(user, bookingId, {
        date: '2030-10-16',
        time: '11:00',
      }),
    ).rejects.toThrow('Ese horario ya está ocupado.');
    expect(manager.query).toHaveBeenCalledTimes(10);
    expect(
      manager.query.mock.calls
        .filter(([query]) =>
          String(query).includes('INSERT INTO portal_appointment_notifications'),
        )
        .map(([, params]) => params[2])
        .sort(),
    ).toEqual(['admin', 'buyer', 'cedis', 'provider']);
    const activityInsert = manager.query.mock.calls.find(([query]) =>
      String(query).includes('INSERT INTO portal_appointment_activity'),
    );
    expect(activityInsert?.[1]).toContain('reschedule_rejected');
  });

  it('avoids subtracting the physically received portion of confirmed commitments twice', async () => {
    const mockN8n = {
      validateDocuments: jest.fn().mockResolvedValue(makeDocumentAnalysis('80')),
    };
    const svc = new AppointmentsService(
      dataSource as unknown as DataSource,
      { get: () => 'storage/appointments' } as unknown as ConfigService,
      mockN8n as any,
    );

    const manager = createValidationManager({
      physicalDelivered: '20',
      committedQuantity: 40,
    });
    dataSource.transaction.mockImplementation(async (operation) =>
      operation(manager as unknown as EntityManager),
    );

    const result = await (svc as any).executeDocumentValidation({
      bookingId: 'booking-1',
      supplierId,
      booking: { id: 'booking-1', order_numbers: ['OC-100'], date: '2030-10-15', time: '10:00' },
      documents: [],
      n8nFiles: [],
      notes: '',
      invoiceType: 'Factura de entrega',
    });

    expect(result.status).toBe('pending_document_review');
    expect(result.confirmedOrders).toEqual([]);
    expect(result.releasedOrders).toEqual([]);
    expect(result.inconsistencies.join(' ')).toContain('supera el saldo disponible (60)');
    expect(manager.query.mock.calls.some(([query]) =>
      String(query).includes('INSERT INTO portal_appointment_receipts'),
    )).toBe(false);
  });

  it('rejects concurrent retryValidation when booking is no longer in validation_error', async () => {
    dataSource.query.mockResolvedValueOnce([{
      id: bookingId,
      supplier_id: supplierId,
      order_numbers: ['OC-100'],
      date: '2030-10-15',
      time: '10:00',
      status: 'pending_document_validation',
    }]);

    await expect(service.retryValidation(user, bookingId)).rejects.toThrow(
      'Solo se puede reintentar una cita en estado validation_error (estado actual: pending_document_validation).',
    );
    expect(dataSource.query).toHaveBeenCalledTimes(1);
    expect(dataSource.query.mock.calls[0][0]).toContain('SELECT id::text AS id');
  });

  it('keeps a failed retry in validation_error when a stored document cannot be read', async () => {
    dataSource.query
      .mockResolvedValueOnce([{
        id: bookingId,
        supplier_id: supplierId,
        order_numbers: ['OC-100'],
        date: '2030-10-15',
        time: '10:00',
        status: 'validation_error',
      }])
      .mockResolvedValueOnce([{
        id: 'document-1',
        file_name: 'factura.xml',
        mime_type: 'application/xml',
        file_size: 100,
        file_path: `${supplierId}/${bookingId}/missing.xml`,
        created_at: '2030-10-15T10:00:00Z',
      }])
      .mockResolvedValueOnce([{ id: bookingId }]);

    await expect(service.retryValidation(user, bookingId)).rejects.toThrow(
      'No se pudo leer el documento "factura.xml" para reintentar la validación.',
    );
    expect(dataSource.query.mock.calls[2][0]).toContain("SET status = 'validation_error'");
    expect(dataSource.query.mock.calls.some(([query]) =>
      String(query).includes("SET status = 'pending_document_validation'"),
    )).toBe(false);
    expect(dataSource.query.mock.calls[2][1]).toEqual([
      bookingId,
      supplierId,
      'No se pudo leer el documento "factura.xml" para reintentar la validación.',
    ]);
  });

  it('throws ConflictException when a stale attempt finishes after another attempt took over (0 rows updated)', async () => {
    const mockN8n = {
      validateDocuments: jest.fn().mockResolvedValue(makeDocumentAnalysis()),
    };
    const svc = new AppointmentsService(
      dataSource as unknown as DataSource,
      { get: () => 'storage/appointments' } as unknown as ConfigService,
      mockN8n as any,
    );
    const manager = createValidationManager({ updateResult: [[], 0] });
    dataSource.transaction.mockImplementation(async (op) => op(manager as unknown as EntityManager));

    await expect(
      (svc as any).executeDocumentValidation({
        bookingId: 'booking-1',
        validationAttemptId: 'stale-attempt-id',
        supplierId,
        booking: { id: 'booking-1', order_numbers: ['OC-100'], date: '2030-10-15', time: '10:00' },
        documents: [],
        n8nFiles: [],
        notes: '',
        invoiceType: 'Factura de entrega',
      }),
    ).rejects.toThrow('La cita cambió de estado durante la validación; se revierte esta ejecución.');

    expect(manager.query.mock.calls.some(([query]) =>
      String(query).includes('UPDATE portal_appointment_bookings'),
    )).toBe(true);
  });

  it('throws ConflictException in timeout catch when booking already belongs to another attempt', async () => {
    const mockN8n = {
      validateDocuments: jest.fn().mockRejectedValue(new Error('The operation was aborted')),
    };
    const svc = new AppointmentsService(
      dataSource as unknown as DataSource,
      { get: () => 'storage/appointments' } as unknown as ConfigService,
      mockN8n as any,
    );
    dataSource.query.mockResolvedValueOnce([[], 0]);

    await expect(
      (svc as any).executeDocumentValidation({
        bookingId: 'booking-1',
        validationAttemptId: 'stale-attempt-id',
        supplierId,
        booking: { id: 'booking-1', order_numbers: ['OC-100'], date: '2030-10-15', time: '10:00' },
        documents: [],
        n8nFiles: [],
        notes: '',
        invoiceType: 'Factura de entrega',
      }),
    ).rejects.toThrow('La cita cambió de estado o pertenece a otro intento de validación.');
  });

  it('accepts DOCUMENTAL_VALIDADO but confirms only supported OCs and releases absent reservations', async () => {
    const analysis = makeDocumentAnalysis();
    analysis.estadoGeneral = 'DOCUMENTAL_VALIDADO';
    const mockN8n = {
      validateDocuments: jest.fn().mockResolvedValue(analysis),
    };
    const svc = new AppointmentsService(
      dataSource as unknown as DataSource,
      { get: () => 'storage/appointments' } as unknown as ConfigService,
      mockN8n as any,
    );
    const manager = createValidationManager({ includeSecondOrder: true });
    dataSource.transaction.mockImplementation(async (op) => op(manager as unknown as EntityManager));

    const result = await (svc as any).executeDocumentValidation({
      bookingId: 'booking-1',
      validationAttemptId: 'valid-attempt-id',
      supplierId,
      booking: { id: 'booking-1', order_numbers: ['OC-100', 'OC-200'], date: '2030-10-15', time: '10:00' },
      documents: [{ id: 'doc-1', name: 'f1.xml' }],
      n8nFiles: [],
      notes: '',
      invoiceType: 'Factura de entrega',
    });

    expect(result.status).toBe('confirmed');
    expect(result.confirmedOrders).toEqual(['OC-100']);
    expect(result.releasedOrders).toEqual(['OC-200']);
    expect(result.receipts).toHaveLength(1);
    const confirmationUpdate = manager.query.mock.calls.find(([query]) =>
      String(query).includes("SET status = 'confirmed'"),
    );
    expect(confirmationUpdate?.[1]).toEqual([
      'booking-1',
      ['OC-100'],
      ['OC-200'],
      expect.any(String),
      'valid-attempt-id',
    ]);
    const receiptInsert = manager.query.mock.calls.find(([query]) =>
      String(query).includes('INSERT INTO portal_appointment_receipts'),
    );
    expect(receiptInsert?.[1]?.[3]).toBe('OC-100');
  });

  it('does not create prereceipts from DOCUMENTAL_VALIDADO when Ganon comparison fails', async () => {
    const analysis = makeDocumentAnalysis();
    analysis.estadoGeneral = 'DOCUMENTAL_VALIDADO';
    analysis.analyses[0].lines[0].unitPrice = '11';
    const mockN8n = {
      validateDocuments: jest.fn().mockResolvedValue(analysis),
    };
    const svc = new AppointmentsService(
      dataSource as unknown as DataSource,
      { get: () => 'storage/appointments' } as unknown as ConfigService,
      mockN8n as any,
    );
    const manager = createValidationManager();
    dataSource.transaction.mockImplementation(async (op) =>
      op(manager as unknown as EntityManager),
    );

    const result = await (svc as any).executeDocumentValidation({
      bookingId: 'booking-1',
      validationAttemptId: 'document-only-attempt',
      supplierId,
      booking: { id: 'booking-1', order_numbers: ['OC-100'], date: '2030-10-15', time: '10:00' },
      documents: [],
      n8nFiles: [],
      notes: '',
      invoiceType: 'Factura de entrega',
    });

    expect(result.status).toBe('pending_document_review');
    expect(result.comparison.documentValidationStatus).toBe('validated');
    expect(result.comparison.status).toBe('review_required');
    expect(result.confirmedOrders).toEqual([]);
    expect(result.releasedOrders).toEqual([]);
    expect(manager.query.mock.calls.some(([query]) =>
      String(query).includes('INSERT INTO portal_appointment_receipts'),
    )).toBe(false);
  });

  it('compares and prereceipts only the selected lines from each purchase order', async () => {
    const mockN8n = {
      validateDocuments: jest.fn().mockResolvedValue(makeDocumentAnalysis()),
    };
    const svc = new AppointmentsService(
      dataSource as unknown as DataSource,
      { get: () => 'storage/appointments' } as unknown as ConfigService,
      mockN8n as any,
    );
    const manager = createValidationManager({ includeSecondLine: true });
    dataSource.transaction.mockImplementation(async (op) =>
      op(manager as unknown as EntityManager),
    );

    const result = await (svc as any).executeDocumentValidation({
      bookingId: 'booking-1',
      validationAttemptId: 'selected-lines-attempt',
      supplierId,
      booking: {
        id: 'booking-1',
        order_numbers: ['OC-100'],
        validation_result: {
          selectedLineIdsByOrder: { 'OC-100': ['line-1'] },
        },
        date: '2030-10-15',
        time: '10:00',
      },
      documents: [],
      n8nFiles: [],
      notes: '',
      invoiceType: 'Factura de entrega',
    });

    expect(result.status).toBe('confirmed');
    expect(result.documentedLinesByOrder['OC-100']).toEqual([
      expect.objectContaining({ lineId: 'line-1' }),
    ]);
    expect(result.receipts[0].data.selectedLineIds).toEqual(['line-1']);
  });

  it('blocks an invoice identity already used in another appointment without creating a prereceipt', async () => {
    const mockN8n = {
      validateDocuments: jest.fn().mockResolvedValue(makeDocumentAnalysis()),
    };
    const svc = new AppointmentsService(
      dataSource as unknown as DataSource,
      { get: () => 'storage/appointments' } as unknown as ConfigService,
      mockN8n as any,
    );
    const manager = createValidationManager({
      duplicateRows: [{ invoice_uuid_normalized: 'UUID-1', invoice_number_normalized: 'F-1' }],
    });
    dataSource.transaction.mockImplementation(async (op) =>
      op(manager as unknown as EntityManager),
    );

    const result = await (svc as any).executeDocumentValidation({
      bookingId: 'booking-1',
      validationAttemptId: 'duplicate-attempt-id',
      supplierId,
      booking: { id: 'booking-1', order_numbers: ['OC-100'], date: '2030-10-15', time: '10:00' },
      documents: [],
      n8nFiles: [],
      notes: '',
      invoiceType: 'Factura de entrega',
    });

    expect(result.status).toBe('pending_document_review');
    expect(result.comparison.status).toBe('blocked');
    expect(result.confirmedOrders).toEqual([]);
    expect(manager.query.mock.calls.some(([query]) =>
      String(query).includes('INSERT INTO portal_appointment_receipts'),
    )).toBe(false);
  });

  it.each([
    ['zero', 0],
    ['negative', -5],
    ['non-numeric', 'abc'],
  ])('sends %s quantity (%s) to pending_document_review without accumulating', async (_label, badQty) => {
    const mockN8n = {
      validateDocuments: jest.fn().mockResolvedValue(makeDocumentAnalysis(badQty)),
    };
    const svc = new AppointmentsService(
      dataSource as unknown as DataSource,
      { get: () => 'storage/appointments' } as unknown as ConfigService,
      mockN8n as any,
    );
    const manager = createValidationManager();
    dataSource.transaction.mockImplementation(async (op) => op(manager as unknown as EntityManager));

    const result = await (svc as any).executeDocumentValidation({
      bookingId: 'booking-1',
      validationAttemptId: 'attempt-1',
      supplierId,
      booking: { id: 'booking-1', order_numbers: ['OC-100'], date: '2030-10-15', time: '10:00' },
      documents: [],
      n8nFiles: [],
      notes: '',
      invoiceType: 'Factura de entrega',
    });

    expect(result.status).toBe('pending_document_review');
    expect(result.confirmedOrders).toEqual([]);
    expect(result.releasedOrders).toEqual([]);
    expect(result.inconsistencies.join(' ')).toContain('Cantidad');
  });

  it('excludes released_at IS NOT NULL and cancelled bookings without receipts when checking duplicates', async () => {
    const svc = new AppointmentsService(dataSource as unknown as DataSource, { get: () => undefined } as any, { validateDocuments: jest.fn() } as any);
    const manager = {
      query: jest.fn(async (sql: string) => {
        if (sql.includes('pg_advisory_xact_lock')) return [];
        if (sql.includes('FROM portal_appointment_invoice_identities paii')) {
          expect(sql).toContain('paii.released_at IS NULL');
          expect(sql).toContain("b.status NOT IN ('cancelled', 'released', 'expired')");
          expect(sql).toContain('FROM portal_appointment_receipts par');
          expect(sql).toContain('FROM receipts r');
          return [];
        }
        return [];
      }),
    };

    const duplicates = await (svc as any).findDuplicateInvoiceIdentities(
      manager,
      supplierId,
      'booking-new',
      [{ uuid: 'UUID-1', number: 'FA144579' }],
    );
    expect(duplicates).toEqual([]);
  });

  it('blocks duplicate invoice when associated booking is active or has a receipt', async () => {
    const svc = new AppointmentsService(dataSource as unknown as DataSource, { get: () => undefined } as any, { validateDocuments: jest.fn() } as any);
    const manager = {
      query: jest.fn(async (sql: string) => {
        if (sql.includes('pg_advisory_xact_lock')) return [];
        if (sql.includes('FROM portal_appointment_invoice_identities paii')) {
          return [{ invoice_uuid_normalized: 'UUID-1', invoice_number_normalized: 'FA144579' }];
        }
        return [];
      }),
    };

    const duplicates = await (svc as any).findDuplicateInvoiceIdentities(
      manager,
      supplierId,
      'booking-new',
      [{ uuid: 'UUID-1', number: 'FA144579' }],
    );
    expect(duplicates).toEqual(['UUID:UUID-1', 'NUMBER:FA144579']);
  });

  it('releases cancelled identity history before inserting new identity and throws ConflictException on concurrent insert', async () => {
    const svc = new AppointmentsService(dataSource as unknown as DataSource, { get: () => undefined } as any, { validateDocuments: jest.fn() } as any);
    const queries: string[] = [];
    const manager = {
      query: jest.fn(async (sql: string) => {
        queries.push(sql);
        return [];
      }),
    };

    await expect(
      (svc as any).persistInvoiceIdentities(
        manager,
        supplierId,
        'booking-new',
        [{ uuid: 'UUID-1', number: 'FA144579' }],
        'review_required',
      ),
    ).rejects.toThrow('La factura FA144579 fue registrada en otra cita durante la validación');

    expect(queries.some((q) => q.includes("released_reason = 'reused_after_cancellation'"))).toBe(true);
  });
});


describe('Aceptacion excepcional de equivalencias', () => {
  const supplierId = 'f628b198-e7b2-46c1-b075-275e777ecf12';
  const bookingId = 'b876aa54-673c-45ab-8c63-c06c267120d6';

  const admin = {
    role: 'admin',
    subject: 'admin-test',
  } as PortalAuthUser;

  const validBody = {
    supplierItemCode: 'PROV-001',
    ganonItemCode: 'GANON-001',
  };

  function makeBooking() {
    return {
      id: bookingId,
      supplier_id: supplierId,
      status: 'pending_document_review',
      order_numbers: ['OC-100'],
      validation_result: {
        estadoGeneral: 'DOCUMENTAL_VALIDADO',
        comparison: {
          documentValidationStatus: 'validated',
          invoices: [{
            unmatchedLines: [{
              invoiceLine: {
                code: 'PROV-001',
                xmlCode: 'PROV-001',
                quantity: 10,
              },
              diagnosticCandidates: [
                {
                  score: 5,
                  lineId: 'line-1',
                  itemCode: 'GANON-001',
                  orderNumber: 'OC-100',
                },
                {
                  score: -3,
                  lineId: 'line-2',
                  itemCode: 'GANON-002',
                  orderNumber: 'OC-100',
                },
              ],
            }],
          }],
        },
      },
    };
  }

  function setup() {
    const booking = makeBooking();

    const manager = {
      query: jest.fn(async (query: unknown) => {
        const sql = String(query);

        if (sql.includes('pg_advisory_xact_lock')) {
          return [];
        }

        if (sql.includes('FOR UPDATE')) {
          return [{ id: bookingId }];
        }

        return [];
      }),
    };

    const ds = {
      query: jest.fn(async (..._args: unknown[]) => [booking]),
      transaction: jest.fn(
        async (callback: (manager: EntityManager) => Promise<unknown>) =>
          callback(manager as unknown as EntityManager),
      ),
    };

    const service = new AppointmentsService(
      ds as unknown as DataSource,
      { get: () => undefined } as unknown as ConfigService,
    );

    const retry = jest
      .spyOn(service, 'retryValidation')
      .mockResolvedValue({
        id: bookingId,
        status: 'confirmed',
      });

    return { service, ds, manager, retry, booking };
  }

  it('acepta el candidato elegible y solicita revalidacion', async () => {
    const { service, manager, retry } = setup();

    const result = await service.acceptEquivalenceAndRevalidate(
      admin,
      bookingId,
      validBody,
    );

    expect(manager.query).toHaveBeenCalledWith(
      expect.stringContaining(
        'INSERT INTO supplier_item_code_equivalences',
      ),
      expect.any(Array),
    );

    expect(retry).toHaveBeenCalledWith(
      admin,
      bookingId,
      true,
    );

    expect(result.status).toBe('confirmed');
  });

  it('rechaza un codigo GANON ajeno al candidato elegible', async () => {
    const { service, ds, retry } = setup();

    await expect(
      service.acceptEquivalenceAndRevalidate(
        admin,
        bookingId,
        {
          ...validBody,
          ganonItemCode: 'GANON-999',
        },
      ),
    ).rejects.toThrow();

    expect(ds.transaction).not.toHaveBeenCalled();
    expect(retry).not.toHaveBeenCalled();
  });

  it('rechaza un codigo de proveedor ajeno a la factura', async () => {
    const { service, ds } = setup();

    await expect(
      service.acceptEquivalenceAndRevalidate(
        admin,
        bookingId,
        {
          ...validBody,
          supplierItemCode: 'PROV-999',
        },
      ),
    ).rejects.toThrow();

    expect(ds.transaction).not.toHaveBeenCalled();
  });

  it('rechaza una cita previamente confirmada', async () => {
    const { service, booking, ds } = setup();

    booking.status = 'confirmed';

    await expect(
      service.acceptEquivalenceAndRevalidate(
        admin,
        bookingId,
        validBody,
      ),
    ).rejects.toThrow();

    expect(ds.transaction).not.toHaveBeenCalled();
  });

  it('rechaza candidatos ambiguos', async () => {
    const { service, booking, ds } = setup();

    booking.validation_result.comparison.invoices[0]
      .unmatchedLines[0].diagnosticCandidates[1].score = 5;

    await expect(
      service.acceptEquivalenceAndRevalidate(
        admin,
        bookingId,
        validBody,
      ),
    ).rejects.toThrow();

    expect(ds.transaction).not.toHaveBeenCalled();
  });

  it('rechaza conversiones enviadas manualmente', async () => {
    const { service, ds } = setup();

    await expect(
      service.acceptEquivalenceAndRevalidate(
        admin,
        bookingId,
        {
          ...validBody,
          unitConversionFactor: 100,
        },
      ),
    ).rejects.toThrow();

    expect(ds.transaction).not.toHaveBeenCalled();
  });

  it('rechaza la aprobacion desde CEDIS', async () => {
    const { service, ds } = setup();

    await expect(
      service.acceptEquivalenceAndRevalidate(
        { role: 'cedis' } as PortalAuthUser,
        bookingId,
        validBody,
      ),
    ).rejects.toThrow();

    expect(ds.transaction).not.toHaveBeenCalled();
  });

  it('rechaza al proveedor en produccion', async () => {
    const { service, ds } = setup();

    const previousEnv = process.env.NODE_ENV;
    const previousFlag =
      process.env.ALLOW_PROVIDER_EQUIVALENCE_APPROVAL;

    try {
      process.env.NODE_ENV = 'production';
      process.env.ALLOW_PROVIDER_EQUIVALENCE_APPROVAL = 'true';

      await expect(
        service.acceptEquivalenceAndRevalidate(
          { role: 'provider', supplierId } as PortalAuthUser,
          bookingId,
          validBody,
        ),
      ).rejects.toThrow();

      expect(ds.transaction).not.toHaveBeenCalled();
    } finally {
      if (previousEnv === undefined) {
        delete process.env.NODE_ENV;
      } else {
        process.env.NODE_ENV = previousEnv;
      }

      if (previousFlag === undefined) {
        delete process.env.ALLOW_PROVIDER_EQUIVALENCE_APPROVAL;
      } else {
        process.env.ALLOW_PROVIDER_EQUIVALENCE_APPROVAL =
          previousFlag;
      }
    }
  });
});

// GANON COMMERCIAL SERVICE TESTS

describe('Commercial confirmation authorization', () => {
  const supplierId = 'f628b198-e7b2-46c1-b075-275e777ecf12';
  const bookingId = 'b876aa54-673c-45ab-8c63-c06c267120d6';
  const hash = 'a'.repeat(64);

  const user = {
    id: 'provider-test',
    subject: 'provider-test-subject',
    name: 'Proveedor de prueba',
    role: 'provider',
    supplierId,
  } as PortalAuthUser;

  const dataSource = {
    query: jest.fn(),
    transaction: jest.fn(),
  };

  let service: AppointmentsService;
  let previousEnabled: string | undefined;

  beforeEach(() => {
    jest.clearAllMocks();

    previousEnabled =
      process.env.GANON_PRICE_TOLERANCE_ENABLED;

    process.env.GANON_PRICE_TOLERANCE_ENABLED = 'true';

    service = new AppointmentsService(
      dataSource as unknown as DataSource,
      { get: () => undefined } as unknown as ConfigService,
    );
  });

  afterEach(() => {
    jest.restoreAllMocks();

    if (previousEnabled === undefined) {
      delete process.env.GANON_PRICE_TOLERANCE_ENABLED;
    } else {
      process.env.GANON_PRICE_TOLERANCE_ENABLED =
        previousEnabled;
    }
  });

  it('rejects confirmation when tolerance is disabled', async () => {
    process.env.GANON_PRICE_TOLERANCE_ENABLED = 'false';

    const retry = jest.spyOn(service, 'retryValidation');

    await expect(
      service.confirmPriceTolerance(user, bookingId, {
        analysisHash: hash,
      }),
    ).rejects.toThrow();

    expect(retry).not.toHaveBeenCalled();
    expect(dataSource.query).not.toHaveBeenCalled();
  });

  it.each(['buyer', 'admin', 'cedis'])(
    'rejects commercial confirmation from role %s',
    async (role) => {
      const retry = jest.spyOn(service, 'retryValidation');

      await expect(
        service.confirmPriceTolerance(
          { ...user, role } as PortalAuthUser,
          bookingId,
          { analysisHash: hash },
        ),
      ).rejects.toThrow();

      expect(retry).not.toHaveBeenCalled();
    },
  );

  it('rejects missing analysis hash', async () => {
    const retry = jest.spyOn(service, 'retryValidation');

    await expect(
      service.confirmPriceTolerance(user, bookingId, {}),
    ).rejects.toThrow();

    expect(retry).not.toHaveBeenCalled();
  });

  it('rejects invalid analysis hash', async () => {
    const retry = jest.spyOn(service, 'retryValidation');

    await expect(
      service.confirmPriceTolerance(user, bookingId, {
        analysisHash: 'invalid-hash',
      }),
    ).rejects.toThrow();

    expect(retry).not.toHaveBeenCalled();
  });

  it('rejects invalid booking identifiers', async () => {
    const retry = jest.spyOn(service, 'retryValidation');

    await expect(
      service.confirmPriceTolerance(user, 'invalid-id', {
        analysisHash: hash,
      }),
    ).rejects.toThrow();

    expect(retry).not.toHaveBeenCalled();
  });

  it('forwards valid acceptance for server revalidation', async () => {
    const retry = jest
      .spyOn(service, 'retryValidation')
      .mockResolvedValue({
        status: 'pending_document_review',
      } as Awaited<ReturnType<AppointmentsService['retryValidation']>>);

    await service.confirmPriceTolerance(
      user,
      bookingId,
      { analysisHash: hash },
    );

    expect(retry).toHaveBeenCalledWith(
      user,
      bookingId,
      true,
      hash,
    );
  });
});

// GANON COMMERCIAL FINAL TESTS

describe('Commercial confirmation lifecycle', () => {
  const supplierId = 'f628b198-e7b2-46c1-b075-275e777ecf12';
  const bookingId = 'b876aa54-673c-45ab-8c63-c06c267120d6';
  const attemptId = '11111111-1111-4111-8111-111111111111';
  const uuid = '22222222-2222-4222-8222-222222222222';

  const actor = {
    id: 'provider-test',
    subject: 'provider-test-subject',
    name: 'Proveedor de prueba',
    role: 'provider',
    supplierId,
  } as PortalAuthUser;

  const config = {
    GANON_PRICE_TOLERANCE_ENABLED: 'true',
    GANON_PRICE_TOLERANCE_PCT: '0.5',
    GANON_PRICE_TOLERANCE_MAX_AMOUNT: '100',
    GANON_PRICE_TOLERANCE_CURRENCY: 'MXN',
  };

  let previous: Record<string, string | undefined>;

  beforeEach(() => {
    previous = {};

    for (const [key, value] of Object.entries(config)) {
      previous[key] = process.env[key];
      process.env[key] = value;
    }
  });

  afterEach(() => {
    for (const key of Object.keys(config)) {
      if (previous[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = previous[key];
      }
    }

    jest.restoreAllMocks();
  });

  async function execute(options: {
    price?: number;
    hash?: string;
    current?: boolean;
    available?: string;
    currency?: string;
  } = {}) {
    const price = options.price ?? 9.98;
    const amount = Number((price * 10).toFixed(2));
    const tax = Number((amount * 0.16).toFixed(2));
    const currency = options.currency ?? 'MXN';

    const original = makeDocumentAnalysis('10');

    const analysis = {
      ...original,
      analyses: original.analyses.map(invoice => ({
        ...invoice,
        uuid,
        currency,
        subtotal: amount.toFixed(2),
        total: (amount + tax).toFixed(2),
        orderNumbers: ['OC-100'],
        lines: invoice.lines.map(line => ({
          ...line,
          invoiceUuid: uuid,
          unitPrice: price.toFixed(2),
          amount: amount.toFixed(2),
          taxRate: 0.16,
          taxAmount: tax.toFixed(2),
        })),
      })),
    };

    const manager = createValidationManager({
      quantityOrdered: options.available ?? '100',
    });

    const originalQuery = manager.query.getMockImplementation();

    manager.query.mockImplementation(
      (query: unknown, ...args: unknown[]) => {
        const sql = String(query);

        if (sql.includes('AS is_current')) {
          return [{ is_current: options.current !== false }];
        }

        if (sql.includes('FROM purchase_orders po')) {
          const rows = originalQuery?.(query, ...args) as
            Array<Record<string, unknown>>;

          return rows.map(row => ({
            ...row,
            po_currency: 'MXN',
            price_includes_tax: false,
            tax_rate: 0.16,
            fiscal_verified_at: '2026-12-09T12:00:00Z',
            fiscal_evidence: {
              source: 'TEST',
              unitPrice: 10,
              taxRate: 0.16,
            },
          }));
        }

        return originalQuery?.(query, ...args);
      },
    );

    const dataSource = {
      query: jest.fn().mockResolvedValue([]),
      transaction: jest.fn().mockImplementation(
        async (operation: any) =>
          operation(manager as unknown as EntityManager),
      ),
    };

    const mockN8n = {
      validateDocuments: jest.fn().mockResolvedValue(analysis),
    };

    const service = new AppointmentsService(
      dataSource as unknown as DataSource,
      { get: () => 'storage/appointments' } as unknown as ConfigService,
      mockN8n as any,
    );

    const xml = Buffer.from(
      '<?xml version="1.0" encoding="UTF-8"?>' +
      '<cfdi:Comprobante ' +
      'xmlns:cfdi="http://www.sat.gob.mx/cfd/4" ' +
      'xmlns:tfd="http://www.sat.gob.mx/TimbreFiscalDigital" ' +
      'Version="4.0" Moneda="' + currency + '">' +
      '<cfdi:Complemento>' +
      '<tfd:TimbreFiscalDigital UUID="' + uuid + '"/>' +
      '</cfdi:Complemento>' +
      '</cfdi:Comprobante>'
    );

    const result = await (service as any).executeDocumentValidation({
      bookingId,
      validationAttemptId: attemptId,
      supplierId,
      booking: {
        id: bookingId,
        order_numbers: ['OC-100'],
        date: '2030-10-15',
        time: '10:00',
      },
      documents: [],
      n8nFiles: [{
        fileName: 'f1.xml',
        buffer: xml,
      }],
      notes: '',
      invoiceType: 'Factura de entrega',
      actor,
      commercialAcceptanceHash: options.hash,
    });

    const calls = manager.query.mock.calls;

    const receipts = calls.filter(([query]) =>
      String(query).includes(
        'INSERT INTO portal_appointment_receipts'
      )
    );

    const payloads: any[] = [];

    for (const [query, values] of calls) {
      if (!String(query).includes(
        'UPDATE portal_appointment_bookings'
      )) continue;

      if (!Array.isArray(values)) continue;

      for (const value of values) {
        if (typeof value !== 'string') continue;

        try {
          const parsed = JSON.parse(value);

          if (parsed?.comparison?.commercialReview) {
            payloads.push(parsed);
          }
        } catch {
          // Ignore non-JSON parameters.
        }
      }
    }

    const payload = payloads[payloads.length - 1];
    const commercial = payload?.comparison?.commercialReview;

    return { result, receipts, commercial, payload };
  }

  it('offers commercial acceptance without creating a receipt', async () => {
    const test = await execute();

    expect(test.result.status).toBe('pending_document_review');

    expect(test.commercial).toMatchObject({
      candidate: true,
      canConfirm: true,
      accepted: false,
    });

    expect(test.receipts).toHaveLength(0);
  });

  it('confirms accepted differences and creates a prereceipt', async () => {
    const first = await execute();

    expect(first.commercial?.canConfirm).toBe(true);

    const accepted = await execute({
      hash: first.commercial.analysisHash,
    });

    expect(accepted.result.status).toBe('confirmed');

    expect(accepted.commercial).toMatchObject({
      accepted: true,
      canConfirm: false,
      acceptedBy: actor.subject,
      acceptedAnalysisHash: first.commercial.analysisHash,
    });

    expect(accepted.receipts).toHaveLength(1);

    expect(accepted.payload.documentedLinesByOrder)
      .toHaveProperty('OC-100');
  });

  it('rejects acceptance when the price has changed', async () => {
    const first = await execute();

    const changed = await execute({
      hash: first.commercial.analysisHash,
      price: 9.97,
    });

    expect(changed.result.status)
      .toBe('pending_document_review');

    expect(changed.commercial.accepted).toBe(false);
    expect(changed.receipts).toHaveLength(0);
  });

  it('rejects acceptance for an expired appointment', async () => {
    const first = await execute();

    const expired = await execute({
      hash: first.commercial.analysisHash,
      current: false,
    });

    expect(expired.result.status)
      .toBe('pending_document_review');

    expect(expired.commercial.canConfirm).toBe(false);
    expect(expired.receipts).toHaveLength(0);
  });

  it('rejects acceptance when available quantity is reduced', async () => {
    const first = await execute();

    const changed = await execute({
      hash: first.commercial.analysisHash,
      available: '5',
    });

    expect(changed.result.status)
      .not.toBe('confirmed');

    expect(changed.receipts).toHaveLength(0);
  });

  it('rejects acceptance when the XML currency changes', async () => {
    const first = await execute();

    const changed = await execute({
      hash: first.commercial.analysisHash,
      currency: 'USD',
    });

    expect(changed.result.status)
      .not.toBe('confirmed');

    expect(changed.receipts).toHaveLength(0);
  });
});
