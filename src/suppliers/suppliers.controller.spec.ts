import { jest } from '@jest/globals';
import { Test, TestingModule } from '@nestjs/testing';
import { ForbiddenException } from '@nestjs/common';
import type { Request } from 'express';
import { KeycloakAuthGuard } from '../auth/keycloak-auth.guard';
import { SuppliersController } from './suppliers.controller';
import { SuppliersService } from './suppliers.service';

describe('SuppliersController', () => {
  let controller: SuppliersController;
  const suppliersService = {
    findProviderProfile: jest.fn(),
    updateProviderProfile: jest.fn(),
  };

  beforeEach(async () => {
    jest.clearAllMocks();
    const module: TestingModule = await Test.createTestingModule({
      controllers: [SuppliersController],
      providers: [{ provide: SuppliersService, useValue: suppliersService }],
    })
      .overrideGuard(KeycloakAuthGuard)
      .useValue({ canActivate: () => true })
      .compile();

    controller = module.get<SuppliersController>(SuppliersController);
  });

  it('should be defined', () => {
    expect(controller).toBeDefined();
  });

  it('uses the authenticated supplier ID to read its own profile', () => {
    const supplierId = 'f628b198-e7b2-46c1-b075-275e777ecf12';
    const request = {
      user: { id: 'user-id', subject: 'subject', name: 'Proveedor', email: '', role: 'provider', supplierId },
    } as unknown as Request;

    controller.findProviderProfile(request);

    expect(suppliersService.findProviderProfile).toHaveBeenCalledWith(supplierId);
  });

  it('does not allow administrators to use the provider profile endpoint', () => {
    const request = {
      user: { id: 'admin-id', subject: 'subject', name: 'Admin', email: '', role: 'admin', supplierId: null },
    } as unknown as Request;

    expect(() => controller.findProviderProfile(request)).toThrow(ForbiddenException);
    expect(suppliersService.findProviderProfile).not.toHaveBeenCalled();
  });

  it('updates the authenticated supplier profile without accepting a client supplier ID', () => {
    const supplierId = 'f628b198-e7b2-46c1-b075-275e777ecf12';
    const profile = { address: 'Calle de prueba' };
    const request = {
      user: { id: 'user-id', subject: 'subject', name: 'Proveedor', email: '', role: 'provider', supplierId },
    } as unknown as Request;

    controller.updateProviderProfile(request, profile);

    expect(suppliersService.updateProviderProfile).toHaveBeenCalledWith(supplierId, profile);
  });
});
