import {
  BadRequestException,
  ConflictException,
  Injectable,
  InternalServerErrorException,
  NotFoundException,
} from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { randomUUID } from 'crypto';
import { DataSource, EntityManager } from 'typeorm';
import { KeycloakAdminService } from './keycloak-admin.service';

interface CreateSupplierInput {
  name: string;
  username: string;
  email: string | null;
  phone: string | null;
  address: string | null;
  netsuiteVendorId: string | null;
  temporaryPassword: string;
}

interface UpdateSupplierInput {
  name: string;
  email: string | null;
  phone: string | null;
  address: string | null;
  netsuiteVendorId: string | null;
}

interface SupplierRow {
  id: string;
  name: string;
  email: string | null;
  phone: string | null;
  address: string | null;
  netsuite_vendor_id: string | null;
  active: boolean;
}

function isSupplierId(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function optionalText(value: unknown, label: string, maxLength: number): string | null {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string') {
    throw new BadRequestException(`${label} debe ser texto.`);
  }
  const text = value.trim();
  if (text.length > maxLength) {
    throw new BadRequestException(`${label} no puede exceder ${maxLength} caracteres.`);
  }
  return text || null;
}

function normalizeSupplierCode(value: string): string {
  return value.normalize('NFKC').trim().toUpperCase().replace(/\s+/g, '');
}

function parseSupplierRfc(value: unknown): string {
  if (typeof value !== 'string') {
    throw new BadRequestException('El RFC del proveedor debe ser texto.');
  }
  const rfc = value.normalize('NFKC').trim().toUpperCase().replace(/[\s-]+/g, '');
  if (!/^[A-ZÑ&]{3,4}\d{6}[A-Z0-9]{3}$/.test(rfc)) {
    throw new BadRequestException('Ingresa un RFC válido de 12 o 13 caracteres.');
  }
  return rfc;
}

function parseItemCodeEquivalence(value: unknown): {
  supplierItemCode: string;
  ganonItemCode: string;
} {
  if (!isRecord(value)) {
    throw new BadRequestException('Los datos de equivalencia no son válidos.');
  }
  const supplierItemCode = optionalText(
    value.supplierItemCode,
    'El código del proveedor',
    200,
  );
  const ganonItemCode = optionalText(
    value.ganonItemCode,
    'El código Ganon',
    200,
  );
  if (!supplierItemCode || !ganonItemCode) {
    throw new BadRequestException('Indica el código del proveedor y el código Ganon.');
  }
  if (normalizeSupplierCode(supplierItemCode) === normalizeSupplierCode(ganonItemCode)) {
    throw new BadRequestException('Los códigos ya coinciden; no requieren equivalencia.');
  }
  return { supplierItemCode, ganonItemCode };
}

function parseCreateSupplier(value: unknown): CreateSupplierInput {
  if (!isRecord(value)) {
    throw new BadRequestException('Los datos del proveedor no son válidos.');
  }
  const name = optionalText(value.name, 'El nombre del proveedor', 200);
  if (!name) throw new BadRequestException('El nombre del proveedor es obligatorio.');

  const username = optionalText(value.username, 'El usuario de acceso', 50);
  if (!username || !/^[a-z0-9._-]{3,50}$/.test(username)) {
    throw new BadRequestException('El usuario debe tener entre 3 y 50 caracteres y solo puede contener letras minúsculas, números, puntos, guiones y guiones bajos.');
  }

  const email = optionalText(value.email, 'El correo del proveedor', 254)?.toLowerCase() ?? null;
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new BadRequestException('Ingresa un correo válido para la cuenta del proveedor.');
  }

  const temporaryPassword = value.temporaryPassword;
  if (typeof temporaryPassword !== 'string' || temporaryPassword.length < 8) {
    throw new BadRequestException('La contraseña temporal debe tener al menos 8 caracteres.');
  }
  if (temporaryPassword.length > 128) {
    throw new BadRequestException('La contraseña temporal no puede exceder 128 caracteres.');
  }

  return {
    name,
    username,
    email,
    phone: optionalText(value.phone, 'El teléfono', 100),
    address: optionalText(value.address, 'El domicilio', 1000),
    netsuiteVendorId: optionalText(value.netsuiteVendorId, 'El ID de NetSuite', 100),
    temporaryPassword,
  };
}

function parseUpdateSupplier(value: unknown): UpdateSupplierInput {
  if (!isRecord(value)) {
    throw new BadRequestException('Los datos del proveedor no son válidos.');
  }
  const name = optionalText(value.name, 'El nombre del proveedor', 200);
  if (!name) throw new BadRequestException('El nombre del proveedor es obligatorio.');


  const email = optionalText(value.email, 'El correo del proveedor', 254)?.toLowerCase() ?? null;
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new BadRequestException('Ingresa un correo válido para la cuenta del proveedor.');
  }

  return {
    name,
    email,
    phone: optionalText(value.phone, 'El teléfono', 100),
    address: optionalText(value.address, 'El domicilio', 1000),
    netsuiteVendorId: optionalText(value.netsuiteVendorId, 'El ID de NetSuite', 100),
  };
}

@Injectable()
export class SuppliersService {
  constructor(
    @InjectDataSource()
    private readonly dataSource: DataSource,
    private readonly keycloakAdmin: KeycloakAdminService,
  ) {}

  async findAll(): Promise<Record<string, unknown>[]> {
    return (await this.dataSource.query(`
      SELECT id, netsuite_vendor_id, name, email, phone, address, rfc, active
      FROM suppliers
      ORDER BY name ASC
    `)) as Record<string, unknown>[];
  }

  async findProviderProfile(supplierId: string): Promise<Record<string, unknown>> {
    if (!isSupplierId(supplierId)) {
      throw new BadRequestException('El ID interno del proveedor no es válido.');
    }
    const rows = (await this.dataSource.query(
      `SELECT id, netsuite_vendor_id, name, email, phone, address, rfc, active
       FROM suppliers WHERE id = $1`,
      [supplierId],
    )) as Array<Record<string, unknown>>;
    if (!rows[0]) throw new NotFoundException('No se encontró el perfil del proveedor.');
    return rows[0];
  }

  async updateProviderProfile(supplierId: string, value: unknown): Promise<Record<string, unknown>> {
    if (!isSupplierId(supplierId)) {
      throw new BadRequestException('El ID interno del proveedor no es válido.');
    }
    if (!isRecord(value)) {
      throw new BadRequestException('Los datos del perfil no son válidos.');
    }
    if (
      Object.prototype.hasOwnProperty.call(value, 'netsuiteVendorId') ||
      Object.prototype.hasOwnProperty.call(value, 'netsuite_vendor_id')
    ) {
      throw new BadRequestException('El proveedor no puede cambiar su ID de NetSuite.');
    }
    const existing = await this.findProviderProfile(supplierId);
    return this.update(supplierId, {
      name: Object.prototype.hasOwnProperty.call(value, 'name') ? value.name : existing.name,
      email: Object.prototype.hasOwnProperty.call(value, 'email') ? value.email : existing.email,
      phone: Object.prototype.hasOwnProperty.call(value, 'phone') ? value.phone : existing.phone,
      address: Object.prototype.hasOwnProperty.call(value, 'address') ? value.address : existing.address,
      netsuiteVendorId: existing.netsuite_vendor_id,
    });
  }

  async create(value: unknown): Promise<Record<string, unknown>> {
    const input = parseCreateSupplier(value);
    const duplicates = (await this.dataSource.query(
      `SELECT id FROM suppliers
       WHERE LOWER(BTRIM(name)) = LOWER(BTRIM($1))
          OR ($2::varchar IS NOT NULL AND netsuite_vendor_id = $2)
       LIMIT 1`,
      [input.name, input.netsuiteVendorId],
    )) as Array<{ id: string }>;
    if (duplicates.length) {
      throw new ConflictException(
        'Ya existe un proveedor con ese nombre o ID de NetSuite.',
      );
    }

    const keycloakUser = await this.keycloakAdmin.createProviderUser(
      input.username,
      input.email,
      input.name,
      input.temporaryPassword,
    );
    const keycloakUserId = keycloakUser.id;

    try {
      const supplier = await this.dataSource.transaction(async (manager) => {
        const rows = (await manager.query(
          `INSERT INTO suppliers
             (netsuite_vendor_id, name, email, phone, address, active)
           VALUES ($1, $2, $3, $4, $5, TRUE)
           RETURNING id, netsuite_vendor_id, name, email, phone, address, active`,
          [
            input.netsuiteVendorId,
            input.name,
            input.email,
            input.phone,
            input.address,
          ],
        )) as Array<Record<string, unknown>>;
        const createdSupplier = rows[0];
        if (!createdSupplier || typeof createdSupplier.id !== 'string') {
          throw new InternalServerErrorException('No se pudo guardar el proveedor en PostgreSQL.');
        }

        await this.linkKeycloakUser(manager, keycloakUserId, createdSupplier.id);
        return createdSupplier;
      });

      return {
        ...supplier,
        keycloak_user_id: keycloakUserId,
        keycloak_username: keycloakUser.username,
      };
    } catch (error) {
      try {
        await this.keycloakAdmin.deleteProviderUser(keycloakUserId);
      } catch {
        throw new InternalServerErrorException(
          'No se pudo guardar el proveedor en PostgreSQL y tampoco se pudo eliminar la cuenta temporal de Keycloak. Revisa ambos sistemas antes de volver a intentarlo.',
        );
      }
      throw error;
    }
  }

  async updateNetSuiteVendorId(id: string, value: unknown): Promise<Record<string, unknown>> {
    if (!isSupplierId(id)) {
      throw new BadRequestException('El ID interno del proveedor no es válido.');
    }
    if (!isRecord(value) || !Object.hasOwn(value, 'netsuiteVendorId')) {
      throw new BadRequestException('Indica el ID de NetSuite; puede ser nulo si aún no se conoce.');
    }

    const netsuiteVendorId = optionalText(value.netsuiteVendorId, 'El ID de NetSuite', 100);
    if (netsuiteVendorId) {
      const duplicate = (await this.dataSource.query(
        `SELECT id FROM suppliers WHERE netsuite_vendor_id = $1 AND id <> $2 LIMIT 1`,
        [netsuiteVendorId, id],
      )) as Array<{ id: string }>;
      if (duplicate.length) {
        throw new ConflictException('Ese ID de NetSuite ya está asignado a otro proveedor.');
      }
    }

    const rows = (await this.dataSource.query(
      `UPDATE suppliers
       SET netsuite_vendor_id = $2, updated_at = NOW()
       WHERE id = $1
       RETURNING id, netsuite_vendor_id, name, email, phone, address, active`,
      [id, netsuiteVendorId],
    )) as Array<Record<string, unknown>>;
    if (!rows[0]) throw new NotFoundException('No se encontró el proveedor.');
    return rows[0];
  }

  async updateRfc(id: string, value: unknown): Promise<Record<string, unknown>> {
    if (!isSupplierId(id)) {
      throw new BadRequestException('El ID interno del proveedor no es válido.');
    }
    if (!isRecord(value) || !Object.prototype.hasOwnProperty.call(value, 'rfc')) {
      throw new BadRequestException('Indica el RFC del proveedor.');
    }
    const rfc = parseSupplierRfc(value.rfc);
    const rows = (await this.dataSource.query(
      `UPDATE suppliers
       SET rfc = $2, updated_at = NOW()
       WHERE id = $1
       RETURNING id, netsuite_vendor_id, name, email, phone, address, rfc, active`,
      [id, rfc],
    )) as Array<Record<string, unknown>>;
    if (!rows[0]) throw new NotFoundException('No se encontró el proveedor.');
    return rows[0];
  }

  async listItemCodeEquivalences(id: string): Promise<Record<string, unknown>[]> {
    if (!isSupplierId(id)) {
      throw new BadRequestException('El ID interno del proveedor no es válido.');
    }
    const supplier = (await this.dataSource.query(
      `SELECT id FROM suppliers WHERE id = $1::uuid`,
      [id],
    )) as Array<{ id: string }>;
    if (!supplier[0]) throw new NotFoundException('No se encontró el proveedor.');
    return (await this.dataSource.query(
      `SELECT id, supplier_id, supplier_item_code, ganon_item_code, status,
              created_by, created_at, approved_by, approved_at
       FROM supplier_item_code_equivalences
       WHERE supplier_id = $1::uuid
       ORDER BY created_at DESC, id`,
      [id],
    )) as Array<Record<string, unknown>>;
  }

  async createItemCodeEquivalence(
    id: string,
    value: unknown,
    actor: string,
  ): Promise<Record<string, unknown>> {
    if (!isSupplierId(id)) {
      throw new BadRequestException('El ID interno del proveedor no es válido.');
    }
    const input = parseItemCodeEquivalence(value);
    const supplier = (await this.dataSource.query(
      `SELECT id FROM suppliers WHERE id = $1::uuid`,
      [id],
    )) as Array<{ id: string }>;
    if (!supplier[0]) throw new NotFoundException('No se encontró el proveedor.');

    try {
      const rows = (await this.dataSource.query(
        `INSERT INTO supplier_item_code_equivalences
           (id, supplier_id, supplier_item_code, supplier_item_code_normalized,
            ganon_item_code, ganon_item_code_normalized, status, created_by)
         VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6, 'pending', $7)
         RETURNING id, supplier_id, supplier_item_code, ganon_item_code,
                   status, created_by, created_at, approved_by, approved_at`,
        [
          randomUUID(),
          id,
          input.supplierItemCode,
          normalizeSupplierCode(input.supplierItemCode),
          input.ganonItemCode,
          normalizeSupplierCode(input.ganonItemCode),
          actor,
        ],
      )) as Array<Record<string, unknown>>;
      if (!rows[0]) {
        throw new InternalServerErrorException('No se pudo guardar la equivalencia del artículo.');
      }
      return rows[0];
    } catch (error) {
      if (isRecord(error) && error.code === '23505') {
        throw new ConflictException('Esa equivalencia ya está registrada para el proveedor.');
      }
      throw error;
    }
  }

  async approveItemCodeEquivalence(
    supplierId: string,
    equivalenceId: string,
    actor: string,
  ): Promise<Record<string, unknown>> {
    if (!isSupplierId(supplierId) || !isSupplierId(equivalenceId)) {
      throw new BadRequestException('El ID de proveedor o equivalencia no es válido.');
    }
    const currentRows = (await this.dataSource.query(
      `SELECT id, supplier_id, supplier_item_code, supplier_item_code_normalized,
              ganon_item_code, ganon_item_code_normalized, status,
              unit_conversion_factor
       FROM supplier_item_code_equivalences
       WHERE id = $1::uuid AND supplier_id = $2::uuid`,
      [equivalenceId, supplierId],
    )) as Array<{
      id: string;
      supplier_item_code_normalized: string;
      ganon_item_code_normalized: string;
      status: string;
      unit_conversion_factor: string | number | null;
    }>;
    if (!currentRows[0]) throw new NotFoundException('No se encontró la equivalencia del proveedor.');
    if (currentRows[0].status === 'rejected') {
      throw new ConflictException('No se puede aprobar una equivalencia que ya fue rechazada.');
    }
    if (
      currentRows[0].unit_conversion_factor !== null &&
      currentRows[0].unit_conversion_factor !== undefined &&
      Number(currentRows[0].unit_conversion_factor) <= 0
    ) {
      throw new BadRequestException('El factor de conversión debe ser mayor que cero.');
    }
    const conflicts = (await this.dataSource.query(
      `SELECT id
       FROM supplier_item_code_equivalences
       WHERE supplier_id = $1::uuid
         AND supplier_item_code_normalized = $2
         AND ganon_item_code_normalized <> $3
         AND status = 'approved'
       LIMIT 1`,
      [
        supplierId,
        currentRows[0].supplier_item_code_normalized,
        currentRows[0].ganon_item_code_normalized,
      ],
    )) as Array<{ id: string }>;
    if (conflicts.length > 0) {
      throw new ConflictException(
        'Ya existe una equivalencia aprobada contradictoria para este proveedor y código.',
      );
    }

    const rows = (await this.dataSource.query(
      `UPDATE supplier_item_code_equivalences
       SET status = 'approved', approved_by = $3, approved_at = NOW()
       WHERE id = $1::uuid AND supplier_id = $2::uuid AND status = 'pending'
       RETURNING id, supplier_id, supplier_item_code, ganon_item_code,
                 supplier_unit, ganon_unit, unit_conversion_factor,
                 status, created_by, created_at, approved_by, approved_at`,
      [equivalenceId, supplierId, actor],
    )) as Array<Record<string, unknown>>;
    if (rows[0]) return rows[0];

    const existing = (await this.dataSource.query(
      `SELECT id, supplier_id, supplier_item_code, ganon_item_code,
              supplier_unit, ganon_unit, unit_conversion_factor,
              status, created_by, created_at, approved_by, approved_at
       FROM supplier_item_code_equivalences
       WHERE id = $1::uuid AND supplier_id = $2::uuid`,
      [equivalenceId, supplierId],
    )) as Array<Record<string, unknown>>;
    if (!existing[0]) throw new NotFoundException('No se encontró la equivalencia del proveedor.');
    if (existing[0].status === 'approved') return existing[0];
    throw new ConflictException('La equivalencia no se puede aprobar en su estado actual.');
  }

  async rejectItemCodeEquivalence(
    supplierId: string,
    equivalenceId: string,
    actor: string,
    body: unknown,
  ): Promise<Record<string, unknown>> {
    if (!isSupplierId(supplierId) || !isSupplierId(equivalenceId)) {
      throw new BadRequestException('El ID de proveedor o equivalencia no es válido.');
    }
    const reason =
      body && typeof body === 'object' && 'reason' in body
        ? String((body as { reason?: unknown }).reason ?? '').trim()
        : '';
    if (!reason) {
      throw new BadRequestException('Debe indicar el motivo del rechazo.');
    }
    const rows = (await this.dataSource.query(
      `UPDATE supplier_item_code_equivalences
       SET status = 'rejected',
           rejected_by = $3,
           rejected_at = NOW(),
           rejection_reason = $4
       WHERE id = $1::uuid AND supplier_id = $2::uuid AND status = 'pending'
       RETURNING id, supplier_id, supplier_item_code, ganon_item_code,
                 supplier_unit, ganon_unit, unit_conversion_factor,
                 status, created_by, created_at, rejected_by, rejected_at, rejection_reason`,
      [equivalenceId, supplierId, actor, reason],
    )) as Array<Record<string, unknown>>;
    if (rows[0]) return rows[0];

    const existing = (await this.dataSource.query(
      `SELECT id, supplier_id, supplier_item_code, ganon_item_code,
              status, created_by, created_at, approved_by, approved_at,
              rejected_by, rejected_at, rejection_reason
       FROM supplier_item_code_equivalences
       WHERE id = $1::uuid AND supplier_id = $2::uuid`,
      [equivalenceId, supplierId],
    )) as Array<Record<string, unknown>>;
    if (!existing[0]) throw new NotFoundException('No se encontró la equivalencia del proveedor.');
    throw new ConflictException('Solo se pueden rechazar equivalencias en estado pending.');
  }

  async update(id: string, value: unknown): Promise<Record<string, unknown>> {
    if (!isSupplierId(id)) {
      throw new BadRequestException('El ID interno del proveedor no es válido.');
    }
    const input = parseUpdateSupplier(value);
    const existingRows = (await this.dataSource.query(
      `SELECT id, name, email, phone, address, netsuite_vendor_id, active
       FROM suppliers WHERE id = $1`,
      [id],
    )) as SupplierRow[];
    const existing = existingRows[0];
    if (!existing) throw new NotFoundException('No se encontró el proveedor.');

    const duplicates = (await this.dataSource.query(
      `SELECT id FROM suppliers
       WHERE id <> $1 AND (
         LOWER(BTRIM(name)) = LOWER(BTRIM($2))
         OR LOWER(BTRIM(email)) = LOWER(BTRIM($3))
         OR ($4::varchar IS NOT NULL AND netsuite_vendor_id = $4)
       )
       LIMIT 1`,
      [id, input.name, input.email, input.netsuiteVendorId],
    )) as Array<{ id: string }>;
    if (duplicates.length) {
      throw new ConflictException(
        'Ya existe otro proveedor con ese nombre, correo o ID de NetSuite.',
      );
    }

    const linkedUsers = (await this.dataSource.query(
      `SELECT keycloak_user_id FROM portal_users
       WHERE supplier_id = $1 AND role IN ('provider', 'proveedor')
       ORDER BY created_at LIMIT 1`,
      [id],
    )) as Array<{ keycloak_user_id: string }>;
    const keycloakUserId = linkedUsers[0]?.keycloak_user_id;
    const keycloakNeedsUpdate = Boolean(
      keycloakUserId &&
      ((existing.email ?? '').toLowerCase() !== (input.email ?? '').toLowerCase() ||
        existing.name !== input.name),
    );
    let originalKeycloakUsername: string | undefined;

    if (keycloakUserId && keycloakNeedsUpdate) {
      originalKeycloakUsername = await this.keycloakAdmin.updateProviderUser(
        keycloakUserId,
        input.email,
        input.name,
      );
    }

    try {
      const rows = (await this.dataSource.query(
        `UPDATE suppliers
         SET name = $2, email = $3, phone = $4, address = $5,
             netsuite_vendor_id = $6, updated_at = NOW()
         WHERE id = $1
         RETURNING id, netsuite_vendor_id, name, email, phone, address, active`,
        [
          id,
          input.name,
          input.email,
          input.phone,
          input.address,
          input.netsuiteVendorId,
        ],
      )) as Array<Record<string, unknown>>;
      if (!rows[0]) throw new NotFoundException('No se encontró el proveedor.');
      return rows[0];
    } catch (error) {
      if (keycloakUserId && keycloakNeedsUpdate) {
        try {
          await this.keycloakAdmin.updateProviderUser(
            keycloakUserId,
            existing.email,
            existing.name,
            originalKeycloakUsername,
          );
        } catch {
          throw new InternalServerErrorException(
            'No se pudo actualizar PostgreSQL ni restaurar los datos anteriores en Keycloak. Revisa ambos sistemas.',
          );
        }
      }
      throw error;
    }
  }

  async setActive(id: string, active: boolean): Promise<Record<string, unknown>> {
    if (!isSupplierId(id)) {
      throw new BadRequestException('El ID interno del proveedor no es válido.');
    }
    const existingRows = (await this.dataSource.query(
      `SELECT id, active FROM suppliers WHERE id = $1`,
      [id],
    )) as Array<{ id: string; active: boolean }>;
    const existing = existingRows[0];
    if (!existing) throw new NotFoundException('No se encontró el proveedor.');
    if (existing.active === active) return this.getById(id);

    const linkedUsers = (await this.dataSource.query(
      `SELECT keycloak_user_id FROM portal_users
       WHERE supplier_id = $1 AND role IN ('provider', 'proveedor')`,
      [id],
    )) as Array<{ keycloak_user_id: string }>;
    const keycloakUserId = linkedUsers[0]?.keycloak_user_id;
    if (keycloakUserId) {
      await this.keycloakAdmin.setProviderUserEnabled(keycloakUserId, active);
    }

    try {
      return await this.dataSource.transaction(async (manager) => {
        const rows = (await manager.query(
          `UPDATE suppliers
           SET active = $2, updated_at = NOW()
           WHERE id = $1
           RETURNING id, netsuite_vendor_id, name, email, phone, address, active`,
          [id, active],
        )) as Array<Record<string, unknown>>;
        if (!rows[0]) throw new NotFoundException('No se encontró el proveedor.');
        await manager.query(
          `UPDATE portal_users
           SET active = $2, updated_at = NOW()
           WHERE supplier_id = $1 AND role IN ('provider', 'proveedor')`,
          [id, active],
        );
        return rows[0];
      });
    } catch (error) {
      if (keycloakUserId) {
        try {
          await this.keycloakAdmin.setProviderUserEnabled(keycloakUserId, existing.active);
        } catch {
          throw new InternalServerErrorException(
            'No se pudo cambiar el estado en PostgreSQL ni restaurarlo en Keycloak. Revisa ambos sistemas.',
          );
        }
      }
      throw error;
    }
  }

  async delete(id: string): Promise<void> {
    if (!isSupplierId(id)) {
      throw new BadRequestException('El ID interno del proveedor no es válido.');
    }

    let keycloakUserIds: string[];
    try {
      keycloakUserIds = await this.dataSource.transaction(async (manager) => {
        const supplierRows = (await manager.query(
          `SELECT id, active FROM suppliers WHERE id = $1 FOR UPDATE`,
          [id],
        )) as Array<{ id: string; active: boolean }>;
        const supplier = supplierRows[0];
        if (!supplier) throw new NotFoundException('No se encontró el proveedor.');
        if (supplier.active) {
          throw new ConflictException(
            'Desactiva el proveedor antes de eliminarlo permanentemente.',
          );
        }

        const historyRows = (await manager.query(
          `SELECT
             EXISTS(SELECT 1 FROM purchase_orders WHERE supplier_id = $1) AS has_orders,
             EXISTS(SELECT 1 FROM evaluations WHERE supplier_id = $1) AS has_evaluations,
             EXISTS(SELECT 1 FROM supplier_commitments WHERE supplier_id = $1) AS has_commitments`,
          [id],
        )) as Array<{
          has_orders: boolean;
          has_evaluations: boolean;
          has_commitments: boolean;
        }>;
        const history = historyRows[0];
        if (!history) {
          throw new InternalServerErrorException(
            'No se pudo verificar si el proveedor tiene historial.',
          );
        }
        if (history.has_orders || history.has_evaluations || history.has_commitments) {
          throw new ConflictException(
            'No se puede eliminar permanentemente este proveedor porque tiene órdenes, evaluaciones u otro historial asociado. Se conservó su registro.',
          );
        }

        const linkedUsers = (await manager.query(
          `SELECT keycloak_user_id FROM portal_users
           WHERE supplier_id = $1 AND role IN ('provider', 'proveedor')`,
          [id],
        )) as Array<{ keycloak_user_id: string | null }>;
        await manager.query(
          `DELETE FROM portal_users
           WHERE supplier_id = $1 AND role IN ('provider', 'proveedor')`,
          [id],
        );
        const deletedRows = (await manager.query(
          `DELETE FROM suppliers WHERE id = $1 RETURNING id`,
          [id],
        )) as Array<{ id: string }>;
        if (!deletedRows[0]) throw new NotFoundException('No se encontró el proveedor.');

        return [
          ...new Set(
            linkedUsers
              .map((user) => user.keycloak_user_id)
              .filter((userId): userId is string => typeof userId === 'string' && !!userId),
          ),
        ];
      });
    } catch (error) {
      const driverError =
        isRecord(error) && isRecord(error.driverError) ? error.driverError : null;
      const code =
        isRecord(error) && typeof error.code === 'string'
          ? error.code
          : typeof driverError?.code === 'string'
            ? driverError.code
            : null;
      if (code === '23503') {
        throw new ConflictException(
          'No se puede eliminar permanentemente este proveedor porque tiene órdenes, evaluaciones u otro historial asociado. Se conservó su registro.',
        );
      }
      throw error;
    }

    for (const keycloakUserId of keycloakUserIds) {
      try {
        await this.keycloakAdmin.deleteProviderUser(keycloakUserId);
      } catch {
        throw new InternalServerErrorException(
          'El proveedor se eliminó de PostgreSQL, pero no se pudo eliminar su cuenta de Keycloak. Verifica ambos sistemas.',
        );
      }
    }
  }

  private async getById(id: string): Promise<Record<string, unknown>> {
    const rows = (await this.dataSource.query(
      `SELECT id, netsuite_vendor_id, name, email, phone, address, active
       FROM suppliers WHERE id = $1`,
      [id],
    )) as Array<Record<string, unknown>>;
    if (!rows[0]) throw new NotFoundException('No se encontró el proveedor.');
    return rows[0];
  }

  private async linkKeycloakUser(
    manager: EntityManager,
    keycloakUserId: string,
    supplierId: string,
  ): Promise<void> {
    await manager.query(
      `INSERT INTO portal_users (id, keycloak_user_id, supplier_id, role, active)
       VALUES (gen_random_uuid(), $1, $2, 'provider', TRUE)`,
      [keycloakUserId, supplierId],
    );
  }
}
