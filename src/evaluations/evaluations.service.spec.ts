import { jest } from '@jest/globals';
import { ConfigService } from '@nestjs/config';
import { DataSource } from 'typeorm';
import { mkdtemp, readFile, rm } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { PortalAuthUser } from '../auth/auth.types';
import { EvaluationsService } from './evaluations.service';

describe('EvaluationsService signature updates', () => {
  let service: EvaluationsService;
  let filesRoot: string;

  beforeEach(async () => {
    filesRoot = await mkdtemp(join(tmpdir(), 'ganon-evaluation-signatures-'));
    service = new EvaluationsService(
      {} as DataSource,
      { get: jest.fn().mockReturnValue('storage/evaluations') } as unknown as ConfigService,
    );
    (service as unknown as { filesRoot: string }).filesRoot = filesRoot;
  });

  describe('EvaluationsService purchase-order commitment history', () => {
    const changedAt = '2026-12-01T14:00:00.000Z';

    it('returns commitment-date changes to buyers and administrators', async () => {
      const query = jest.fn().mockResolvedValue([{
        id: '1',
        supplier_id: 'supplier-1',
        supplier_name: 'Proveedor Uno',
        po_number: 'OC-100',
        previous_date: '2026-12-10',
        new_date: '2026-12-15',
        changed_at: changedAt,
        changed_by: 'Integración de órdenes',
      }]);
      const service = new EvaluationsService(
        { query } as unknown as DataSource,
        { get: jest.fn().mockReturnValue('storage/evaluations') } as unknown as ConfigService,
      );

      await expect(service.getCommitmentDateHistory({ role: 'buyer' } as PortalAuthUser))
        .resolves.toEqual([expect.objectContaining({ po_number: 'OC-100', changed_at: changedAt })]);
      expect(query).toHaveBeenCalledWith(
        expect.stringContaining('purchase_order_commitment_date_history'),
        [null, null],
      );
    });

    it('limits provider history requests to the authenticated supplier and requested order', async () => {
      const supplierId = '2f6d2e66-d02f-4f2d-9bd6-cba4adfb2240';
      const query = jest.fn().mockResolvedValue([]);
      const service = new EvaluationsService(
        { query } as unknown as DataSource,
        { get: jest.fn().mockReturnValue('storage/evaluations') } as unknown as ConfigService,
      );

      await expect(service.getCommitmentDateHistory(
        { role: 'provider', supplierId } as PortalAuthUser,
        'OC-100',
      ))
        .resolves.toEqual([]);
      expect(query).toHaveBeenCalledWith(
        expect.stringContaining('h.supplier_id = $1::uuid'),
        [supplierId, 'OC-100'],
      );
    });

    it('does not allow CEDIS to read the commitment-date history', async () => {
      const query = jest.fn();
      const service = new EvaluationsService(
        { query } as unknown as DataSource,
        { get: jest.fn().mockReturnValue('storage/evaluations') } as unknown as ConfigService,
      );

      await expect(service.getCommitmentDateHistory({ role: 'cedis' } as PortalAuthUser))
        .rejects.toThrow('No puedes consultar los cambios');
      expect(query).not.toHaveBeenCalled();
    });

    it('explains when the commitment-date history migration is missing', async () => {
      const query = jest.fn().mockRejectedValue({
        driverError: { code: '42P01' },
      });
      const service = new EvaluationsService(
        { query } as unknown as DataSource,
        { get: jest.fn().mockReturnValue('storage/evaluations') } as unknown as ConfigService,
      );

      await expect(service.getCommitmentDateHistory({ role: 'buyer' } as PortalAuthUser))
        .rejects.toThrow('20261201_add_purchase_order_commitment_date_history.sql');
    });

    it('updates a provider order, records the actor and notifies staff roles', async () => {
      const manager = { query: jest.fn() };
      manager.query
        .mockResolvedValueOnce([{
          id: 'order-id',
          current_date: '2026-12-10',
          today: '2026-12-01',
          supplier_name: 'Proveedor Uno',
        }])
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([{ id: '45', changed_at: changedAt }])
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([]);
      const dataSource = {
        transaction: jest.fn().mockImplementation(async (operation) => operation(manager)),
      };
      const service = new EvaluationsService(
        dataSource as unknown as DataSource,
        { get: jest.fn().mockReturnValue('storage/evaluations') } as unknown as ConfigService,
      );
      const supplierId = '2f6d2e66-d02f-4f2d-9bd6-cba4adfb2240';

      await expect(service.updateProviderCommitmentDate(
        { role: 'provider', supplierId, name: 'Usuario proveedor' } as PortalAuthUser,
        { orderNumber: 'OC-100', date: '2026-12-15', reason: 'Retraso de transporte' },
      )).resolves.toMatchObject({
        changed: true,
        previousDate: '2026-12-10',
        expectedDeliveryDate: '2026-12-15',
        changedAt,
      });

      expect(manager.query).toHaveBeenCalledWith(
        expect.stringContaining('SET supplier_commitment_date_override = $2::date'),
        ['order-id', '2026-12-15'],
      );
      expect(manager.query).toHaveBeenCalledWith(
        expect.stringContaining('app.commitment_changed_by'),
        ['Proveedor: Usuario proveedor'],
      );
      expect(
        manager.query.mock.calls
          .filter(([query]) =>
            String(query).includes('INSERT INTO purchase_order_commitment_date_notifications'),
          )
          .map(([, params]) => params[4])
          .sort(),
      ).toEqual(['admin', 'buyer', 'cedis', 'provider']);
    });

    it('rejects invalid commitment dates without opening a database transaction', async () => {
      const transaction = jest.fn();
      const service = new EvaluationsService(
        { transaction } as unknown as DataSource,
        { get: jest.fn().mockReturnValue('storage/evaluations') } as unknown as ConfigService,
      );

      await expect(service.updateProviderCommitmentDate(
        { role: 'provider', supplierId: 'supplier-id' } as PortalAuthUser,
        { orderNumber: 'OC-100', date: '2026-02-31' },
      )).rejects.toThrow('Selecciona una fecha válida.');
      expect(transaction).not.toHaveBeenCalled();
    });

    it('explains when the commitment-date migration is missing', async () => {
      const transaction = jest.fn().mockRejectedValue({
        driverError: { code: '42703' },
      });
      const service = new EvaluationsService(
        { transaction } as unknown as DataSource,
        { get: jest.fn().mockReturnValue('storage/evaluations') } as unknown as ConfigService,
      );

      await expect(service.updateProviderCommitmentDate(
        {
          role: 'provider',
          supplierId: '2f6d2e66-d02f-4f2d-9bd6-cba4adfb2240',
          name: 'Usuario proveedor',
        } as PortalAuthUser,
        { orderNumber: 'OC-100', date: '2026-12-15' },
      )).rejects.toThrow('Falta aplicar la migración 20261201_add_provider_commitment_date_editing.sql');
    });

    it('returns the original and current commitment dates on each order', async () => {
      const query = jest.fn().mockResolvedValue([{
        order_id: 'order-1',
        po_number: 'OC-100',
        supplier_id: 'supplier-1',
        supplier_name: 'Proveedor Uno',
        supplier_address: 'Av. Reforma 100, CDMX',
        order_date: '2026-12-01',
        initial_expected_delivery_date: '2026-12-10',
        expected_delivery_date: '2026-12-15',
        status: 'pending',
        total_amount: '100',
        currency: 'MXN',
        line_id: 'line-1',
        line_number: 1,
        item_id: 'item-1',
        item_name: 'Producto',
        description: '',
        quantity_ordered: '2',
        quantity_received: '0',
        unit: 'PZA',
        unit_price: '50',
        line_amount: '100',
      }]);
      const service = new EvaluationsService(
        { query } as unknown as DataSource,
        { get: jest.fn().mockReturnValue('storage/evaluations') } as unknown as ConfigService,
      );

      const orders = await service.getPortalOrders();
      expect(orders[0]).toMatchObject({
        supplierAddress: 'Av. Reforma 100, CDMX',
        initialExpectedDeliveryDate: '2026-12-10',
        expectedDeliveryDate: '2026-12-15',
      });
    });

    it('returns each NetSuite line separately even when article and line number repeat', async () => {
      const baseLine = {
        order_id: 'order-1',
        po_number: 'OC-100',
        supplier_id: 'supplier-1',
        supplier_name: 'Proveedor Uno',
        supplier_address: null,
        order_date: '2026-12-01',
        initial_expected_delivery_date: '2026-12-10',
        expected_delivery_date: '2026-12-10',
        status: 'pending',
        total_amount: '150',
        currency: 'MXN',
        line_number: 1,
        item_id: 'item-1',
        item_name: 'CP19BN',
        description: 'Cinta',
        quantity_received: '0',
        unit: 'ROLLO',
        unit_price: '50',
        line_amount: '100',
      };
      const query = jest.fn().mockResolvedValue([
        { ...baseLine, line_id: 'line-1', quantity_ordered: '2' },
        { ...baseLine, line_id: 'line-2', quantity_ordered: '1' },
      ]);
      const service = new EvaluationsService(
        { query } as unknown as DataSource,
        { get: jest.fn().mockReturnValue('storage/evaluations') } as unknown as ConfigService,
      );

      const orders = await service.getPortalOrders();
      expect(orders[0].lines).toHaveLength(2);
      expect(orders[0].lines).toEqual(expect.arrayContaining([
        expect.objectContaining({ lineId: 'line-1', sku: 'CP19BN', orderedQty: 2 }),
        expect.objectContaining({ lineId: 'line-2', sku: 'CP19BN', orderedQty: 1 }),
      ]));
    });

    it('does not drop purchase orders that have no line rows yet', async () => {
      const query = jest.fn().mockResolvedValue([{
        order_id: 'order-2',
        po_number: 'OC-200',
        supplier_id: 'supplier-1',
        supplier_name: 'Proveedor Uno',
        order_date: '2026-12-01',
        initial_expected_delivery_date: '2026-12-10',
        expected_delivery_date: '2026-12-10',
        status: 'pending',
        total_amount: '100',
        currency: 'MXN',
        line_id: null,
        line_number: null,
        item_id: null,
        item_name: '',
        description: '',
        quantity_ordered: null,
        quantity_received: null,
        unit: null,
        unit_price: null,
        line_amount: null,
      }]);
      const service = new EvaluationsService(
        { query } as unknown as DataSource,
        { get: jest.fn().mockReturnValue('storage/evaluations') } as unknown as ConfigService,
      );

      const orders = await service.getPortalOrders();
      expect(orders).toHaveLength(1);
      expect(orders[0]).toMatchObject({ oc: 'OC-200', lines: [], fullyReceived: false });
    });

    it('uses the synchronized NetSuite status instead of quantities for general delivery status', async () => {
      const common = {
        supplier_id: 'supplier-1',
        supplier_name: 'Proveedor Uno',
        order_date: '2026-12-01',
        initial_expected_delivery_date: '2026-12-10',
        expected_delivery_date: '2026-12-10',
        status_source: 'netsuite_status_sync',
        total_amount: '100',
        currency: 'MXN',
        line_id: 'line-1',
        line_number: 1,
        item_id: 'item-1',
        item_name: 'Producto',
        description: '',
        quantity_ordered: '2',
        quantity_received: '0',
        unit: 'PZA',
        unit_price: '50',
        line_amount: '100',
      };
      const query = jest.fn().mockResolvedValue([
        { ...common, order_id: 'closed-order', po_number: 'OC-300', status: 'closed' },
        { ...common, order_id: 'delivered-order', po_number: 'OC-400', status: 'delivered' },
        { ...common, order_id: 'partial-order', po_number: 'OC-500', status: 'partially_received' },
        { ...common, order_id: 'pending-order', po_number: 'OC-600', status: 'pending' },
        { ...common, order_id: 'rpb-order', po_number: 'OC-700', status: 'received_pending_billing' },
      ]);
      const service = new EvaluationsService(
        { query } as unknown as DataSource,
        { get: jest.fn().mockReturnValue('storage/evaluations') } as unknown as ConfigService,
      );

      const orders = await service.getPortalOrders();
      expect(orders.map((order) => order.deliveryStatus)).toEqual([
        'closed',
        'delivered',
        'partially_received',
        'pending',
        'received_pending_billing',
      ]);
      expect(orders[0].fullyReceived).toBe(false);
      expect(orders[1].fullyReceived).toBe(false);
    });
  });

  afterEach(async () => {
    await rm(filesRoot, { recursive: true, force: true });
  });

  it('replaces signatures using new files without deleting the previous files', async () => {
    const saveSignatures = (
      service as unknown as {
        writeSignatures: (
          evaluationId: string,
          signers: Array<{
            name: string;
            role: string;
            company: string;
            signatureData: string;
          }>,
        ) => Promise<Array<{ filePath: string | null }>>;
      }
    ).writeSignatures.bind(service);
    const signer = {
      name: 'Comprador',
      role: 'Comprador',
      company: 'GANON',
      signatureData:
        'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a0ioAAAAASUVORK5CYII=',
    };

    const [previous] = await saveSignatures('evaluation-1', [signer]);
    const [replacement] = await saveSignatures('evaluation-1', [signer]);

    expect(replacement.filePath).not.toBe(previous.filePath);
    await expect(readFile(join(filesRoot, previous.filePath!))).resolves.toBeTruthy();
    await expect(readFile(join(filesRoot, replacement.filePath!))).resolves.toBeTruthy();
  });
});
