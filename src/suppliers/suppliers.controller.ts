
import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  Param,
  Patch,
  Post,
  Req,
  UseGuards,
} from '@nestjs/common';
import type { Request } from 'express';
import { KeycloakAuthGuard } from '../auth/keycloak-auth.guard';
import { PortalAuthUser } from '../auth/auth.types';
import { SuppliersService } from './suppliers.service';

function currentUser(request: Request): PortalAuthUser {
  if (!request.user) throw new ForbiddenException('No se pudo identificar al usuario.');
  return request.user;
}

function requireAdmin(user: PortalAuthUser): void {
  if (user.role !== 'admin') {
    throw new ForbiddenException('Solo el administrador puede gestionar proveedores.');
  }
}

function requireProviderSupplierId(user: PortalAuthUser): string {
  if (user.role !== 'provider' || !user.supplierId) {
    throw new ForbiddenException('Solo el proveedor autenticado puede consultar su perfil.');
  }
  return user.supplierId;
}

@Controller('suppliers')
@UseGuards(KeycloakAuthGuard)
export class SuppliersController {
  constructor(private readonly suppliersService: SuppliersService) {}

  @Get('profile')
  findProviderProfile(@Req() request: Request) {
    return this.suppliersService.findProviderProfile(
      requireProviderSupplierId(currentUser(request)),
    );
  }

  @Patch('profile')
  updateProviderProfile(@Req() request: Request, @Body() body: unknown) {
    return this.suppliersService.updateProviderProfile(
      requireProviderSupplierId(currentUser(request)),
      body,
    );
  }

  @Get()
  findAll(@Req() request: Request) {
    requireAdmin(currentUser(request));
    return this.suppliersService.findAll();
  }

  @Post()
  create(@Req() request: Request, @Body() body: unknown) {
    requireAdmin(currentUser(request));
    return this.suppliersService.create(body);
  }

  @Patch(':id')
  update(@Req() request: Request, @Param('id') id: string, @Body() body: unknown) {
    requireAdmin(currentUser(request));
    return this.suppliersService.update(id, body);
  }

  @Patch(':id/active')
  setActive(@Req() request: Request, @Param('id') id: string, @Body() body: unknown) {
    requireAdmin(currentUser(request));
    if (
      typeof body !== 'object' ||
      body === null ||
      !('active' in body) ||
      typeof body.active !== 'boolean'
    ) {
      throw new BadRequestException('Indica si el proveedor debe quedar activo o inactivo.');
    }
    return this.suppliersService.setActive(id, body.active);
  }

  @Delete(':id')
  async delete(@Req() request: Request, @Param('id') id: string): Promise<void> {
    requireAdmin(currentUser(request));
    await this.suppliersService.delete(id);
  }

  @Patch(':id/netsuite-vendor-id')
  updateNetSuiteVendorId(
    @Req() request: Request,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    requireAdmin(currentUser(request));
    return this.suppliersService.updateNetSuiteVendorId(id, body);
  }

  @Patch(':id/rfc')
  updateRfc(@Req() request: Request, @Param('id') id: string, @Body() body: unknown) {
    requireAdmin(currentUser(request));
    return this.suppliersService.updateRfc(id, body);
  }

  @Get(':id/item-code-equivalences')
  listItemCodeEquivalences(@Req() request: Request, @Param('id') id: string) {
    requireAdmin(currentUser(request));
    return this.suppliersService.listItemCodeEquivalences(id);
  }

  @Post(':id/item-code-equivalences')
  createItemCodeEquivalence(
    @Req() request: Request,
    @Param('id') id: string,
    @Body() body: unknown,
  ) {
    const user = currentUser(request);
    requireAdmin(user);
    return this.suppliersService.createItemCodeEquivalence(id, body, user.subject || user.id);
  }

  @Patch(':id/item-code-equivalences/:equivalenceId/approve')
  approveItemCodeEquivalence(
    @Req() request: Request,
    @Param('id') id: string,
    @Param('equivalenceId') equivalenceId: string,
  ) {
    const user = currentUser(request);
    requireAdmin(user);
    return this.suppliersService.approveItemCodeEquivalence(
      id,
      equivalenceId,
      user.subject || user.id,
    );
  }

  @Patch(':id/item-code-equivalences/:equivalenceId/reject')
  rejectItemCodeEquivalence(
    @Req() request: Request,
    @Param('id') id: string,
    @Param('equivalenceId') equivalenceId: string,
    @Body() body: unknown,
  ) {
    const user = currentUser(request);
    requireAdmin(user);
    return this.suppliersService.rejectItemCodeEquivalence(
      id,
      equivalenceId,
      user.subject || user.id,
      body,
    );
  }
}
