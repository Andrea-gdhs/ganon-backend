import { jest } from '@jest/globals';
import { ForbiddenException } from '@nestjs/common';
import type { Request } from 'express';
import { EvaluationsController } from './evaluations.controller';
import { EvaluationsService } from './evaluations.service';
import { SuppliersController } from '../suppliers/suppliers.controller';
import { SuppliersService } from '../suppliers/suppliers.service';
import type { PortalAuthUser } from '../auth/auth.types';

function mockRequest(user: PortalAuthUser): Request {
  return { user } as unknown as Request;
}

describe('EvaluationsController & SuppliersController – role permissions', () => {
  const ownSupplierId = '11111111-1111-4111-8111-111111111111';
  const otherSupplierId = '22222222-2222-4222-8222-222222222222';

  const makeUser = (role: PortalAuthUser['role'], supplierId: string | null = null): PortalAuthUser => ({
    id: `user-${role}`,
    subject: `sub-${role}`,
    name: role,
    email: `${role}@ganon.test`,
    role,
    supplierId,
  });

  it('allows admin to query all purchase orders', async () => {
    const getPortalOrders = jest.fn().mockResolvedValue([{ id: 'po-1' }, { id: 'po-2' }]);
    const controller = new EvaluationsController({ getPortalOrders } as unknown as EvaluationsService);

    const res = await controller.getPortalOrders(mockRequest(makeUser('admin')));
    expect(getPortalOrders).toHaveBeenCalledWith();
    expect(res).toHaveLength(2);
  });

  it('allows buyer to query all purchase orders', async () => {
    const getPortalOrders = jest.fn().mockResolvedValue([{ id: 'po-1' }, { id: 'po-2' }]);
    const controller = new EvaluationsController({ getPortalOrders } as unknown as EvaluationsService);

    const res = await controller.getPortalOrders(mockRequest(makeUser('buyer')));
    expect(getPortalOrders).toHaveBeenCalledWith();
    expect(res).toHaveLength(2);
  });

  it('allows cedis to query all purchase orders', async () => {
    const getPortalOrders = jest.fn().mockResolvedValue([{ id: 'po-1' }, { id: 'po-2' }]);
    const controller = new EvaluationsController({ getPortalOrders } as unknown as EvaluationsService);

    const res = await controller.getPortalOrders(mockRequest(makeUser('cedis')));
    expect(getPortalOrders).toHaveBeenCalledWith();
    expect(res).toHaveLength(2);
  });

  it('forbids cedis from managing suppliers or modifying evaluations', () => {
    const evalController = new EvaluationsController({} as unknown as EvaluationsService);
    const supController = new SuppliersController({} as unknown as SuppliersService);
    const cedisReq = mockRequest(makeUser('cedis'));

    expect(() => evalController.create(cedisReq, {})).toThrow(ForbiddenException);
    expect(() => evalController.update(cedisReq, 'eval-1', {})).toThrow(ForbiddenException);
    expect(() => supController.create(cedisReq, {})).toThrow(ForbiddenException);
  });

  it('restricts provider to query only their own purchase orders', async () => {
    const getPortalOrders = jest.fn().mockResolvedValue([{ id: 'po-own' }]);
    const controller = new EvaluationsController({ getPortalOrders } as unknown as EvaluationsService);

    const res = await controller.getPortalOrders(mockRequest(makeUser('provider', ownSupplierId)));
    expect(getPortalOrders).toHaveBeenCalledWith(ownSupplierId);
    expect(res).toEqual([{ id: 'po-own' }]);
  });

  it('forbids provider from querying another supplier order history', () => {
    const controller = new EvaluationsController({} as unknown as EvaluationsService);
    const providerReq = mockRequest(makeUser('provider', ownSupplierId));

    expect(() => controller.getSupplierOrderHistory(providerReq, otherSupplierId)).toThrow(ForbiddenException);
  });
});
