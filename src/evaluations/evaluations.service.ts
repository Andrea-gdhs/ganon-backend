import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  InternalServerErrorException,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DataSource, EntityManager } from 'typeorm';
import { randomUUID } from 'crypto';
import { mkdir, readFile, rm, writeFile } from 'fs/promises';
import { join, resolve } from 'path';
import { PortalAuthUser } from '../auth/auth.types';
import {
  COMMITMENT_CATALOG,
  CommitmentOption,
  getCommitmentOption,
} from './evaluation-catalog';
import {
  calculateManualEvaluation,
  calculateOtifMetrics,
  ManualEvaluationInputs,
  OtifMetrics,
  PerformanceLine,
} from './evaluation-metrics';

type SqlExecutor = Pick<EntityManager, 'query'>;

interface PeriodRange {
  type: 'mensual' | 'trimestral' | 'primer_semestre' | 'segundo_semestre';
  start: string;
  end: string;
}

export interface SupplierRow {
  id: string;
  name: string;
  email: string | null;
}

export interface SupplierCatalogRow {
  id: string;
  name: string;
  active: boolean;
}

interface PerformanceRow {
  expected_delivery_date: string;
  first_receipt_date: string | null;
  ordered_quantity: string;
  first_receipt_quantity: string;
  first_items_match: boolean | null;
}

interface SupplierOrderLineRow {
  order_id: string;
  order_number: string;
  created_date: string;
  order_date: string;
  initial_expected_delivery_date: string | null;
  expected_delivery_date: string | null;
  line_id: string;
  line_number: string | number | null;
  item_id: string | null;
  item_name: string | null;
  description: string;
  unit: string | null;
  ordered_quantity: string;
  delivered_quantity: string;
}

const EMPTY_MANUAL_EVALUATION: ManualEvaluationInputs = {
  openQualityCases: null,
  closedQualityCases: null,
  billingIncidents: null,
  returnIncidents: null,
  criticalityLevel: null,
};

interface EvaluationRow {
  id: string;
  supplier_id: string;
  supplier_name: string;
  period_type: PeriodRange['type'];
  period_start: string;
  period_end: string;
  evaluation_date: string | null;
  reported_by: string | null;
  buyer_name: string | null;
  buyer_role: string | null;
  supplier_contact_name: string | null;
  supplier_contact_role: string | null;
  supplier_email: string | null;
  supplier_extension: string | null;
  score: string | null;
  comments: string | null;
  status: string;
  created_at: string;
  supplier_response_status: string | null;
  supplier_response_text: string | null;
  supplier_response_signer_name: string | null;
  supplier_response_at: string | null;
  supplier_response_signature_file_path: string | null;
}

interface EvaluationSignerInput {
  name: string;
  role: string;
  company: string;
  signatureData: string | null;
}

interface PreparedSigner extends EvaluationSignerInput {
  filePath: string | null;
}

const CATEGORY_DB_VALUE: Record<CommitmentOption['category'], string> = {
  Operativos: 'operativo',
  Administrativos: 'administrativo',
  Estratégicos: 'estrategico',
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function postgresErrorCode(error: unknown): string | undefined {
  if (!isRecord(error)) return undefined;
  if (typeof error.code === 'string') return error.code;
  if (isRecord(error.driverError) && typeof error.driverError.code === 'string') {
    return error.driverError.code;
  }
  return undefined;
}

function stringValue(value: unknown, label: string, required = false): string {
  if (typeof value !== 'string') {
    if (required) throw new BadRequestException(`${label} es obligatorio.`);
    return '';
  }
  const result = value.trim();
  if (required && !result) throw new BadRequestException(`${label} es obligatorio.`);
  return result;
}

function decimalValue(value: unknown, label: string): number | null {
  if (value === undefined || value === null || value === '') return null;
  const result = Number(value);
  if (!Number.isFinite(result) || result < 0 || result > 100) {
    throw new BadRequestException(`${label} debe ser un porcentaje de 0 a 100.`);
  }
  return result;
}

function nonnegativeInteger(value: unknown, label: string): number | null {
  if (value === undefined || value === null || value === '') return null;
  const result = Number(value);
  if (!Number.isSafeInteger(result) || result < 0) {
    throw new BadRequestException(`${label} debe ser un entero no negativo.`);
  }
  return result;
}

function parseManualEvaluation(value: unknown): ManualEvaluationInputs {
  if (value === undefined || value === null) return EMPTY_MANUAL_EVALUATION;
  if (!isRecord(value)) {
    throw new BadRequestException('Los datos manuales de la evaluación no son válidos.');
  }
  const criticalityLevel = stringValue(value.criticalityLevel, 'La criticidad');
  if (criticalityLevel && !['Bajo', 'Medio', 'Alto'].includes(criticalityLevel)) {
    throw new BadRequestException('La criticidad debe ser Bajo, Medio o Alto.');
  }
  return {
    openQualityCases: nonnegativeInteger(value.openQualityCases, 'Los casos abiertos'),
    closedQualityCases: nonnegativeInteger(value.closedQualityCases, 'Los casos cerrados'),
    billingIncidents: nonnegativeInteger(value.billingIncidents, 'Las incidencias de facturación'),
    returnIncidents: nonnegativeInteger(value.returnIncidents, 'Las devoluciones'),
    criticalityLevel: criticalityLevel || null,
  };
}

function validDate(value: unknown, label: string): string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new BadRequestException(`${label} debe tener formato AAAA-MM-DD.`);
  }
  const date = new Date(`${value}T00:00:00.000Z`);
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== value) {
    throw new BadRequestException(`${label} no es una fecha válida.`);
  }
  return value;
}

function uuidValue(value: unknown, label: string): string {
  const result = stringValue(value, label, true);
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(result)) {
    throw new BadRequestException(`${label} no tiene un identificador válido.`);
  }
  return result;
}

function parsePeriod(value: unknown, startValue: unknown, endValue: unknown): PeriodRange {
  const start = validDate(startValue, 'La fecha inicial');
  const end = validDate(endValue, 'La fecha final');
  if (start > end) throw new BadRequestException('La fecha inicial debe preceder a la final.');
  if (
    value !== 'mensual' &&
    value !== 'trimestral' &&
    value !== 'primer_semestre' &&
    value !== 'segundo_semestre'
  ) {
    throw new BadRequestException('El tipo de periodo no es válido.');
  }

  const first = new Date(`${start}T00:00:00.000Z`);
  const last = new Date(`${end}T00:00:00.000Z`);
  const year = first.getUTCFullYear();
  const month = first.getUTCMonth();
  const expectedStart = (monthIndex: number) =>
    `${year}-${String(monthIndex + 1).padStart(2, '0')}-01`;
  const expectedEnd = (monthIndex: number) => {
    const date = new Date(Date.UTC(year, monthIndex + 1, 0));
    return date.toISOString().slice(0, 10);
  };
  let valid = false;

  if (value === 'mensual') {
    valid = start === expectedStart(month) && end === expectedEnd(month);
  } else if (value === 'trimestral') {
    const quarterStart = Math.floor(month / 3) * 3;
    valid =
      month === quarterStart &&
      start === expectedStart(quarterStart) &&
      end === expectedEnd(quarterStart + 2);
  } else if (value === 'primer_semestre') {
    valid = month === 0 && start === expectedStart(0) && end === expectedEnd(5);
  } else {
    valid = month === 6 && start === expectedStart(6) && end === expectedEnd(11);
  }

  if (!valid || first.getUTCFullYear() !== last.getUTCFullYear()) {
    throw new BadRequestException('Las fechas no corresponden al periodo seleccionado.');
  }
  return { type: value, start, end };
}

function validateSignature(dataUrl: string, number: number): void {
  const match = /^data:image\/png;base64,([A-Za-z0-9+/]+={0,2})$/.exec(dataUrl);
  if (!match) {
    throw new BadRequestException(`La firma ${number} debe ser una imagen PNG en base64.`);
  }
  const data = Buffer.from(match[1], 'base64');
  if (!data.length || data.length > 1024 * 1024) {
    throw new BadRequestException(`La firma ${number} excede el tamaño permitido de 1 MB.`);
  }
  const pngSignature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  if (
    data.length < 24 ||
    !data.subarray(0, 8).equals(pngSignature) ||
    data.toString('ascii', 12, 16) !== 'IHDR' ||
    data.readUInt32BE(16) > 4000 ||
    data.readUInt32BE(20) > 2000
  ) {
    throw new BadRequestException(`La firma ${number} no es un PNG válido o supera el tamaño permitido.`);
  }
}

function parseSigners(value: unknown): EvaluationSignerInput[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 5) {
    throw new BadRequestException('Se permiten hasta cinco firmantes por evaluación.');
  }
  const roles = new Set<string>();
  return value.map((entry, index) => {
    if (!isRecord(entry)) {
      throw new BadRequestException(`La firma ${index + 1} no es válida.`);
    }
    const name = stringValue(entry.name, `El nombre del firmante ${index + 1}`, true);
    const role = stringValue(entry.role, `El cargo del firmante ${index + 1}`, true);
    const company = stringValue(entry.company, `La empresa del firmante ${index + 1}`, true);
    if (roles.has(role.toLowerCase())) {
      throw new BadRequestException('No se puede repetir el cargo de un firmante.');
    }
    roles.add(role.toLowerCase());
    const signatureData =
      entry.signatureData === undefined || entry.signatureData === null
        ? null
        : stringValue(entry.signatureData, `La firma ${index + 1}`, true);
    if (signatureData) validateSignature(signatureData, index + 1);
    return { name, role, company, signatureData };
  });
}

function parseCommitments(value: unknown): CommitmentOption[] {
  if (!Array.isArray(value) || value.length > 29) {
    throw new BadRequestException('La lista de compromisos no es válida.');
  }
  const titles = new Set<string>();
  return value.map((title, index) => {
    const option = typeof title === 'string' ? getCommitmentOption(title) : undefined;
    if (!option) {
      throw new BadRequestException(`El compromiso ${index + 1} no pertenece al catálogo.`);
    }
    if (titles.has(title)) throw new BadRequestException('No se pueden repetir compromisos.');
    titles.add(title);
    return option;
  });
}

function metricsFromCriteria(
  rows: Array<{ category: string; criterion_name: string; score: string | null; comments: string | null }>,
): Record<string, unknown> {
  const snapshot = rows.find(
    (row) => row.category === 'resumen' && row.criterion_name === 'snapshot',
  );
  if (!snapshot?.comments) {
    throw new InternalServerErrorException('La evaluación no contiene un snapshot de métricas.');
  }
  try {
    const parsed: unknown = JSON.parse(snapshot.comments);
    if (!isRecord(parsed)) {
      throw new InternalServerErrorException('El snapshot guardado no tiene el formato esperado.');
    }
    return parsed;
  } catch {
    throw new InternalServerErrorException('No se pudo leer el snapshot guardado de la evaluación.');
  }
}

@Injectable()
export class EvaluationsService {
  private readonly filesRoot: string;

  constructor(
    private readonly dataSource: DataSource,
    config: ConfigService,
  ) {
    this.filesRoot = resolve(
      process.cwd(),
      config.get<string>('EVALUATION_FILES_DIR', 'storage/evaluations'),
    );
  }

  getCommitmentCatalog(): readonly CommitmentOption[] {
    return COMMITMENT_CATALOG;
  }

  async getActiveSuppliers(): Promise<SupplierRow[]> {
    return (await this.dataSource.query(
      `SELECT id, name, email FROM suppliers WHERE active = TRUE ORDER BY name`,
    )) as SupplierRow[];
  }

  async getSupplierCatalog(): Promise<SupplierCatalogRow[]> {
    return (await this.dataSource.query(
      `SELECT id, name, active FROM suppliers ORDER BY name`,
    )) as SupplierCatalogRow[];
  }

  async getSupplierOrderHistory(supplierId: string): Promise<Record<string, unknown>[]> {
    await this.requireSupplier(supplierId);
    const rows = (await this.dataSource.query(
      `SELECT po.id::text AS order_id,
              po.po_number AS order_number,
              po.created_at::date::text AS created_date,
              COALESCE(po.order_date::date, po.created_at::date)::text AS order_date,
              po.initial_expected_delivery_date::date::text AS initial_expected_delivery_date,
              po.expected_delivery_date::date::text AS expected_delivery_date,
              pol.id::text AS line_id, pol.line_number, pol.item_id::text AS item_id,
              pol.item_name, COALESCE(pol.description, '') AS description, pol.unit,
              pol.quantity_ordered::text AS ordered_quantity,
              COALESCE(
                SUM(rl.quantity_delivered) FILTER (
                  WHERE r.receipt_type = 'final' AND r.status IN ('released', 'completed')
                ), 0
              )::text AS delivered_quantity
       FROM purchase_orders po
       JOIN purchase_order_lines pol ON pol.purchase_order_id = po.id
       LEFT JOIN receipts r ON r.purchase_order_id = po.id
       LEFT JOIN receipt_lines rl
         ON rl.receipt_id = r.id AND rl.purchase_order_line_id = pol.id
       WHERE po.supplier_id = $1
       GROUP BY po.id, pol.id
       ORDER BY po.expected_delivery_date DESC, po.order_date DESC, pol.line_number, pol.id`,
      [supplierId],
    )) as SupplierOrderLineRow[];
    const orders = new Map<string, {
      id: string;
      orderNumber: string;
      createdDate: string;
      orderDate: string;
      initialExpectedDeliveryDate: string | null;
      expectedDeliveryDate: string | null;
      lines: Array<Record<string, unknown>>;
    }>();
    for (const row of rows) {
      let order = orders.get(row.order_id);
      if (!order) {
        order = {
          id: row.order_id,
          orderNumber: row.order_number,
          createdDate: row.created_date,
          orderDate: row.order_date,
          initialExpectedDeliveryDate: row.initial_expected_delivery_date,
          expectedDeliveryDate: row.expected_delivery_date,
          lines: [],
        };
        orders.set(row.order_id, order);
      }
      const orderedQuantity = Number(row.ordered_quantity);
      const deliveredQuantity = Number(row.delivered_quantity);
      order.lines.push({
        id: row.line_id,
        lineNumber: row.line_number,
        itemId: row.item_id,
        sku: row.item_name,
        description: row.description,
        orderedQuantity,
        deliveredQuantity,
        pendingQuantity: Math.max(0, orderedQuantity - deliveredQuantity),
        unit: row.unit,
      });
    }
    return [...orders.values()];
  }

    
async getPortalOrders(supplierId?: string): Promise<Record<string, unknown>[]> {
  if (supplierId) {
    await this.requireSupplier(supplierId);
  }

  const rows = (await this.dataSource.query(
    `
    SELECT
      po.id::text AS order_id,
      po.po_number,
      po.supplier_id::text AS supplier_id,
      s.name AS supplier_name,
      s.address AS supplier_address,
      COALESCE(po.order_date::date, po.created_at::date)::text AS order_date,
      po.initial_expected_delivery_date::date::text AS initial_expected_delivery_date,
      po.expected_delivery_date::date::text AS expected_delivery_date,
      po.status,
      po.status_source,
      po.total_amount::text AS total_amount,
      po.currency,
      pol.id::text AS line_id,
      pol.line_number,
      pol.item_id::text AS item_id,
      COALESCE(pol.item_name, pol.item_id::text, '') AS item_name,
      COALESCE(pol.description, '') AS description,
      pol.quantity_ordered::text AS quantity_ordered,
      COALESCE(pol.quantity_received, 0)::text AS quantity_received,
      pol.unit,
      pol.unit_price::text AS unit_price,
      pol.amount::text AS line_amount
    FROM purchase_orders po
    JOIN suppliers s ON s.id = po.supplier_id
    LEFT JOIN purchase_order_lines pol ON pol.purchase_order_id = po.id
    WHERE ($1::uuid IS NULL OR po.supplier_id = $1::uuid)
    ORDER BY
      po.expected_delivery_date DESC,
      po.order_date DESC,
      po.po_number,
      pol.line_number,
      pol.id
    `,
    [supplierId || null],
  )) as Array<{
    order_id: string;
    po_number: string;
    supplier_id: string;
    supplier_name: string;
    supplier_address: string | null;
    order_date: string;
    initial_expected_delivery_date: string | null;
    expected_delivery_date: string | null;
    status: string;
    status_source: string | null;
    total_amount: string;
    currency: string;
    line_id: string | null;
    line_number: string | number | null;
    item_id: string | null;
    item_name: string;
    description: string;
    quantity_ordered: string;
    quantity_received: string;
    unit: string | null;
    unit_price: string | null;
    line_amount: string | null;
  }>;

  const orders = new Map<string, Record<string, unknown>>();

  for (const row of rows) {
    let order = orders.get(row.order_id);

    if (!order) {
      order = {
        id: row.order_id,
        oc: row.po_number,
        providerId: row.supplier_id,
        providerName: row.supplier_name,
        supplierAddress: row.supplier_address,
        date: row.expected_delivery_date || row.order_date,
        orderDate: row.order_date,
        initialExpectedDeliveryDate: row.initial_expected_delivery_date,
        expectedDeliveryDate: row.expected_delivery_date,
        amount: Number(row.total_amount),
        status: row.status,
        statusSource: row.status_source,
        currency: row.currency,
        lines: [],
      };

      orders.set(row.order_id, order);
    }

    const orderedQty = Number(row.quantity_ordered);
    const receivedQty = Number(row.quantity_received);
    const pendingQty = Math.max(0, orderedQty - receivedQty);

    if (row.line_id) (order.lines as Array<Record<string, unknown>>).push({
      lineId: row.line_id,
      lineNumber: row.line_number,
      itemId: row.item_id,
      sku: row.item_name,
      description: row.description,
      orderedQty,
      receivedQty,
      pendingQty,
      fullyReceived: pendingQty === 0,
      unit: row.unit,
      unitPrice: row.unit_price === null ? null : Number(row.unit_price),
      amount: row.line_amount === null ? null : Number(row.line_amount),
    });
  }

  for (const order of orders.values()) {
    const lines = order.lines as Array<Record<string, unknown>>;

    const totalOrdered = lines.reduce(
      (sum, line) => sum + Number(line.orderedQty || 0),
      0,
    );

    const totalReceived = lines.reduce(
      (sum, line) => sum + Number(line.receivedQty || 0),
      0,
    );

    const totalPending = lines.reduce(
      (sum, line) => sum + Number(line.pendingQty || 0),
      0,
    );

    order.totalOrderedQty = totalOrdered;
    order.totalReceivedQty = totalReceived;
    order.totalPendingQty = totalPending;
    order.fullyReceived = lines.length > 0 && totalPending === 0;
    const statusSource =
      typeof order.statusSource === 'string' ? order.statusSource : '';
    const storedStatus = typeof order.status === 'string' ? order.status.toLowerCase() : '';
    const externalStatus =
      statusSource === 'netsuite_status_sync'
        ? storedStatus
        : '';
    order.deliveryStatus = [
      'closed',
      'delivered',
      'partially_received',
      'pending',
      'received_pending_billing',
    ].includes(externalStatus)
      ? externalStatus
      : lines.length === 0
        ? 'pending'
        : totalPending === 0
          ? 'delivered'
          : totalReceived > 0
            ? 'partially_received'
            : 'pending';
  }

  return [...orders.values()];
}

  async getCommitmentDateHistory(
    user: PortalAuthUser,
    orderNumber?: string,
  ): Promise<Record<string, unknown>[]> {
    let supplierId: string | null = null;
    if (user.role === 'provider') {
      if (!user.supplierId) {
        throw new ForbiddenException('Tu usuario no tiene un proveedor asignado.');
      }
      supplierId = user.supplierId;
    } else if (user.role !== 'buyer' && user.role !== 'admin') {
      throw new ForbiddenException(
        'No puedes consultar los cambios de fechas compromiso.',
      );
    }
    try {
      return (await this.dataSource.query(
        `SELECT h.id::text AS id, h.supplier_id::text AS supplier_id,
                s.name AS supplier_name, h.po_number,
                h.previous_date::date::text AS previous_date,
                h.new_date::date::text AS new_date,
                h.changed_at, h.changed_by
         FROM purchase_order_commitment_date_history h
         JOIN suppliers s ON s.id = h.supplier_id
         WHERE ($1::uuid IS NULL OR h.supplier_id = $1::uuid)
           AND ($2::text IS NULL OR h.po_number = $2::text)
         ORDER BY h.changed_at DESC, h.id DESC
         LIMIT 1000`,
        [supplierId, orderNumber?.trim() || null],
      )) as Record<string, unknown>[];
    } catch (error) {
      const code = postgresErrorCode(error);
      if (code === '42703' || code === '42P01') {
        throw new ServiceUnavailableException(
          'No está disponible el historial de fechas compromiso. Verifica que se aplicó 20261201_add_purchase_order_commitment_date_history.sql en la misma base de datos del backend y reinícialo.',
        );
      }
      throw error;
    }
  }

  async updateProviderCommitmentDate(
    user: PortalAuthUser,
    input: unknown,
  ): Promise<Record<string, unknown>> {
    if (user.role !== 'provider' || !user.supplierId) {
      throw new ForbiddenException('Solo el proveedor asignado puede cambiar la fecha compromiso.');
    }
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw new BadRequestException('Indica la orden y la nueva fecha compromiso.');
    }
    const body = input as Record<string, unknown>;
    const orderNumber = typeof body.orderNumber === 'string' ? body.orderNumber.trim() : '';
    const newDate = typeof body.date === 'string' ? body.date.trim() : '';
    const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
    if (!orderNumber || orderNumber.length > 100) {
      throw new BadRequestException('Indica un número de orden válido.');
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(newDate)) {
      throw new BadRequestException('Selecciona una fecha válida.');
    }
    const [year, month, day] = newDate.split('-').map(Number);
    const parsedDate = new Date(Date.UTC(year, month - 1, day));
    if (
      parsedDate.getUTCFullYear() !== year ||
      parsedDate.getUTCMonth() !== month - 1 ||
      parsedDate.getUTCDate() !== day
    ) {
      throw new BadRequestException('Selecciona una fecha válida.');
    }
    if (reason.length > 500) {
      throw new BadRequestException('El motivo no puede exceder 500 caracteres.');
    }

    try {
      return await this.dataSource.transaction(async (manager) => {
        const orders = (await manager.query(
          `SELECT po.id::text AS id, po.expected_delivery_date::date::text AS current_date,
                  (NOW() AT TIME ZONE 'America/Mexico_City')::date::text AS today,
                  s.name AS supplier_name
           FROM purchase_orders po
           JOIN suppliers s ON s.id = po.supplier_id
           WHERE po.supplier_id = $1::uuid AND po.po_number = $2
           FOR UPDATE OF po`,
          [user.supplierId, orderNumber],
        )) as Array<{
          id: string;
          current_date: string | null;
          today: string;
          supplier_name: string;
        }>;
        const order = orders[0];
        if (!order) throw new NotFoundException('No se encontró esa orden para tu proveedor.');
        if (newDate < order.today) {
          throw new BadRequestException('La nueva fecha compromiso no puede ser anterior a hoy.');
        }
        if (order.current_date === newDate) {
          return { changed: false, orderNumber, expectedDeliveryDate: newDate };
        }

        await manager.query(
          `SELECT set_config('app.commitment_changed_by', $1, true)`,
          [`Proveedor: ${user.name}`.slice(0, 100)],
        );
        await manager.query(
          `UPDATE purchase_orders
           SET supplier_commitment_date_override = $2::date,
               expected_delivery_date = $2::date,
               updated_at = NOW()
           WHERE id = $1::uuid`,
          [order.id, newDate],
        );
        const historyRows = (await manager.query(
          `SELECT id::text AS id, changed_at
           FROM purchase_order_commitment_date_history
           WHERE purchase_order_id = $1::uuid
             AND previous_date IS NOT DISTINCT FROM $2::date
             AND new_date = $3::date
           ORDER BY id DESC
           LIMIT 1`,
          [order.id, order.current_date, newDate],
        )) as Array<{ id: string; changed_at: string }>;
        const history = historyRows[0];
        if (!history) {
          throw new InternalServerErrorException('No se pudo registrar el cambio de fecha compromiso.');
        }

        const dateLabel = (value: string | null) => value ? value.split('-').reverse().join('/') : 'sin fecha';
        const title = 'Cambio de fecha compromiso';
        const message = `${order.supplier_name} actualizó la fecha compromiso de la OC ${orderNumber} de ${dateLabel(order.current_date)} a ${dateLabel(newDate)}.${reason ? ` Motivo: ${reason}` : ''}`;
        for (const recipientRole of ['buyer', 'admin', 'cedis', 'provider']) {
          await manager.query(
            `INSERT INTO purchase_order_commitment_date_notifications
               (id, history_id, supplier_id, po_number, recipient_role, title, message)
             VALUES ($1::uuid, $2::bigint, $3::uuid, $4, $5, $6, $7)`,
            [randomUUID(), history.id, user.supplierId, orderNumber, recipientRole, title, message],
          );
        }
        return {
          changed: true,
          orderNumber,
          previousDate: order.current_date,
          expectedDeliveryDate: newDate,
          changedAt: history.changed_at,
          changedBy: user.name,
        };
      });
    } catch (error) {
      const code = postgresErrorCode(error);
      if (code === '42703' || code === '42P01') {
        throw new ServiceUnavailableException(
          'Falta aplicar la migración 20261201_add_provider_commitment_date_editing.sql en la base de datos y reiniciar el backend.',
        );
      }
      throw error;
    }
  }

  async previewMetrics(
    supplierId: string,
    periodType: unknown,
    periodStart: unknown,
    periodEnd: unknown,
  ): Promise<Record<string, unknown>> {
    await this.requireSupplier(supplierId);
    const period = parsePeriod(periodType, periodStart, periodEnd);
    return this.buildSnapshot(
      this.dataSource,
      supplierId,
      period,
      null,
      EMPTY_MANUAL_EVALUATION,
    );
  }

  async updateEvaluation(
    user: PortalAuthUser,
    id: string,
    value: unknown,
  ): Promise<Record<string, unknown>> {
    try {
    const body = (value && typeof value === 'object' ? value : {}) as Record<string, unknown>;
    const notes = typeof body.notes === 'string' ? body.notes.trim() : null;
    const commitments = Array.isArray(body.commitments) ? body.commitments : null;
    const resetReview = body.resetReview === true;

    const previousReview = resetReview
      ? (await this.dataSource.query(
          `SELECT supplier_response_status
           FROM evaluations
           WHERE id = $1::uuid`,
          [id],
        ))[0]?.supplier_response_status
      : null;

    // Optional full-field update (edit mode)
    const supplierId = typeof body.supplierId === 'string' ? body.supplierId.trim() : null;
    const periodType = typeof body.periodType === 'string' ? body.periodType.trim() : null;
    const periodStart = typeof body.periodStart === 'string' ? body.periodStart.trim() : null;
    const periodEnd = typeof body.periodEnd === 'string' ? body.periodEnd.trim() : null;
    const sellOut = (body.sellOutPercentage !== undefined && body.sellOutPercentage !== null && body.sellOutPercentage !== '')
      ? Number(body.sellOutPercentage) : null;
    const manualEval = (body.manualEvaluation && typeof body.manualEvaluation === 'object')
      ? body.manualEvaluation as Record<string, unknown> : null;
    const openQC = manualEval?.openQualityCases !== undefined ? (manualEval.openQualityCases === null || manualEval.openQualityCases === '' ? null : Number(manualEval.openQualityCases)) : null;
    const closedQC = manualEval?.closedQualityCases !== undefined ? (manualEval.closedQualityCases === null || manualEval.closedQualityCases === '' ? null : Number(manualEval.closedQualityCases)) : null;
    const billingInc = manualEval?.billingIncidents !== undefined ? (manualEval.billingIncidents === null || manualEval.billingIncidents === '' ? null : Number(manualEval.billingIncidents)) : null;
    const returnInc = manualEval?.returnIncidents !== undefined ? (manualEval.returnIncidents === null || manualEval.returnIncidents === '' ? null : Number(manualEval.returnIncidents)) : null;
    const criticality = manualEval ? (typeof manualEval.criticalityLevel === 'string' ? manualEval.criticalityLevel : null) : null;

    const isFullUpdate = !!(supplierId || periodType || periodStart || periodEnd || body.sellOutPercentage !== undefined || manualEval);

    if (isFullUpdate && supplierId) {
      // Recalculate snapshot with new values
      const period = periodType && periodStart && periodEnd
        ? { type: periodType as 'mensual' | 'trimestral' | 'primer_semestre' | 'segundo_semestre', start: periodStart, end: periodEnd }
        : null;
      const manualInputs: ManualEvaluationInputs = {
        openQualityCases: openQC,
        closedQualityCases: closedQC,
        billingIncidents: billingInc,
        returnIncidents: returnInc,
        criticalityLevel: criticality,
      };
      let snapshot: Awaited<ReturnType<EvaluationsService['buildSnapshot']>> | null = null;
      if (period) {
        try {
          snapshot = await this.buildSnapshot(this.dataSource, supplierId, period, sellOut, manualInputs);
        } catch {
          snapshot = null;
        }
      }
      const manualCalc = snapshot ? snapshot.manualEvaluation as ReturnType<typeof calculateManualEvaluation> : null;
      const newScore = manualCalc ? manualCalc.finalScore : null;
      const newStatus = snapshot && newScore !== null ? (snapshot.dataPending ? 'draft' : 'published') : 'draft';

      await this.dataSource.query(
        `UPDATE evaluations
         SET supplier_id = COALESCE($2::uuid, supplier_id),
             period_type = COALESCE($3::text, period_type),
             period_start = COALESCE($4::date, period_start),
             period_end = COALESCE($5::date, period_end),
             score = COALESCE($6::numeric, score),
             status = COALESCE($7::text, status),
             comments = COALESCE($8::text, comments),
             supplier_response_status = CASE WHEN $9::boolean THEN NULL ELSE supplier_response_status END,
             supplier_response_text = CASE WHEN $9::boolean THEN NULL ELSE supplier_response_text END,
             updated_at = NOW()
         WHERE id = $1::uuid`,
        [id, supplierId || null, periodType || null, periodStart || null, periodEnd || null,
         newScore, newStatus, typeof body.comments === 'string' ? body.comments.trim() : notes, resetReview],
      );
      if (snapshot) {
        if (manualEval) {
          const ot = manualEval.onTimeRate !== undefined && manualEval.onTimeRate !== null && manualEval.onTimeRate !== '' ? Number(manualEval.onTimeRate) : null;
          const inf = manualEval.inFullRate !== undefined && manualEval.inFullRate !== null && manualEval.inFullRate !== '' ? Number(manualEval.inFullRate) : null;
          if (ot !== null && Number.isFinite(ot)) {
            (snapshot.manualEvaluation as Record<string, unknown>).onTimeRate = ot;
            if (snapshot.otif) (snapshot.otif as Record<string, unknown>).onTimeRate = ot / 100;
          }
          if (inf !== null && Number.isFinite(inf)) {
            (snapshot.manualEvaluation as Record<string, unknown>).inFullRate = inf;
            if (snapshot.otif) (snapshot.otif as Record<string, unknown>).inFullRate = inf / 100;
          }
          if (ot !== null && inf !== null && Number.isFinite(ot) && Number.isFinite(inf) && snapshot.otif) {
            (snapshot.otif as Record<string, unknown>).otif = (ot / 100) * (inf / 100);
            const me = snapshot.manualEvaluation as Record<string, unknown>;
            const otifPct = ((ot / 100) * (inf / 100)) * 100;
            const incPct = Number(me.incidentPercentage ?? 0);
            const calcScore = Number(Math.max(0, Math.min(100, otifPct - incPct)).toFixed(1));
            const cls = calcScore >= 90 ? 'A · Excelente' : calcScore >= 75 ? 'B · Bueno' : calcScore >= 60 ? 'C · Regular' : 'D · Crítico';
            const act = calcScore >= 90 ? 'Mantener desempeño' : calcScore >= 75 ? 'Seguimiento preventivo' : 'Plan de acción correctivo';
            me.finalScore = calcScore;
            me.classification = cls;
            me.action = act;
            (snapshot as Record<string, unknown>).finalScore = calcScore;
            (snapshot as Record<string, unknown>).dataPending = false;
            (snapshot as Record<string, unknown>).evaluationStatus = 'published';
            await this.dataSource.query(`UPDATE evaluations SET score = $2::numeric, status = 'published', updated_at = NOW() WHERE id = $1::uuid`, [id, calcScore]);
          }
        }
        try {
          await this.dataSource.query(`DELETE FROM evaluation_criteria WHERE evaluation_id = $1::uuid`, [id]);
          await this.saveCriteria(this.dataSource.manager, id, snapshot, JSON.stringify(snapshot));
        } catch { /* ignore criteria update error */ }
      }
      if (Array.isArray(body.commitments)) {
        try {
          const parsedCommitments = parseCommitments(body.commitments);
          await this.dataSource.query(`DELETE FROM evaluation_commitments WHERE evaluation_id = $1::uuid`, [id]);
          for (const commitment of parsedCommitments) {
            const inserted = (await this.dataSource.query(
              `INSERT INTO supplier_commitments
                (supplier_id, category, title, status, submitted_at, created_at, updated_at)
               VALUES ($1, $2, $3, 'submitted', NOW(), NOW(), NOW())
               RETURNING id`,
              [supplierId, CATEGORY_DB_VALUE[commitment.category], commitment.title],
            )) as Array<{ id: string }>;
            await this.dataSource.query(
              `INSERT INTO evaluation_commitments (evaluation_id, commitment_id) VALUES ($1, $2)`,
              [id, inserted[0].id],
            );
          }
        } catch { /* ignore commitment update error */ }
      }
      if (body.signers && typeof body.signers === 'object') {
        const previousSignatures = (await this.dataSource.query(
          `SELECT signature_file_path
           FROM evaluation_signatures
           WHERE evaluation_id = $1::uuid`,
          [id],
        )) as Array<{ signature_file_path: string | null }>;
        const parsedSigners = parseSigners(body.signers);
        const preparedSigners = await this.writeSignatures(id, parsedSigners);
        try {
          await this.dataSource.transaction(async (manager) => {
            await manager.query(
              `DELETE FROM evaluation_signatures WHERE evaluation_id = $1::uuid`,
              [id],
            );
            for (const [index, signer] of preparedSigners.entries()) {
              await manager.query(
                `INSERT INTO evaluation_signatures
                  (evaluation_id, signer_name, signer_role, signature_file_path, signature_order)
                 VALUES ($1, $2, $3, $4, $5)`,
                [id, signer.name, `${signer.role} · ${signer.company}`, signer.filePath, index + 1],
              );
            }
          });
        } catch (error) {
          await this.removeSignatureFiles(
            id,
            preparedSigners.map((signer) => signer.filePath),
          );
          throw error;
        }
        await this.removeSignatureFiles(
          id,
          previousSignatures.map((signer) => signer.signature_file_path),
        );
      }
    } else {
      await this.dataSource.query(
        `UPDATE evaluations
         SET comments = COALESCE($2::text, comments),
             supplier_response_status = CASE WHEN $3::boolean THEN NULL ELSE supplier_response_status END,
             supplier_response_text = CASE WHEN $3::boolean THEN NULL ELSE supplier_response_text END,
             updated_at = NOW()
         WHERE id = $1::uuid`,
        [id, typeof body.comments === 'string' ? body.comments.trim() : notes, resetReview],
      );
    }
    await this.dataSource.transaction(async (manager) => {
      await this.notifyEvaluationEvents(manager, id);

      if (resetReview && previousReview === 'review_requested') {
        await manager.query(
          `INSERT INTO public.notifications (
             supplier_id,
             title,
             message,
             notification_type,
             related_record_id
           )
           SELECT
             e.supplier_id,
             'Evaluacion corregida y reenviada',
             'Compras atendio tu solicitud de revision. Consulta nuevamente la evaluacion y responde los compromisos asignados.',
             'provider:evaluation_resent',
             e.id
           FROM evaluations e
           WHERE e.id = $1::uuid
             AND e.status = 'published'
             AND e.supplier_response_status IS NULL
             AND NOT EXISTS (
               SELECT 1
               FROM public.notifications n
               WHERE n.supplier_id = e.supplier_id
                 AND n.related_record_id = e.id
                 AND n.notification_type = 'provider:evaluation_resent'
                 AND n.created_at >= e.updated_at
             )`,
          [id],
        );
      }
    });

    return this.getEvaluation(id, user);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      throw new BadRequestException(`Error al actualizar evaluación: ${msg}`);
    }
  }

  private async notifyEvaluationEvents(
    manager: EntityManager,
    evaluationId: string,
  ): Promise<void> {
    await manager.query(
      `SELECT pg_advisory_xact_lock(
         hashtext('ganon_evaluation_notifications'),
         hashtext($1::text)
       )`,
      [evaluationId],
    );

    await manager.query(
      `WITH evaluation_context AS (
         SELECT
           e.id,
           e.supplier_id,
           e.status,
           e.supplier_response_status,
           s.name AS supplier_name,
           EXISTS (
             SELECT 1
             FROM evaluation_commitments ec
             WHERE ec.evaluation_id = e.id
           ) AS has_commitments
         FROM evaluations e
         JOIN suppliers s ON s.id = e.supplier_id
         WHERE e.id = $1::uuid
       ),
       events AS (
         SELECT
           e.id,
           e.supplier_id,
           'provider:evaluation_available' AS event_type,
           'Nueva evaluacion disponible' AS title,
           'Tienes una evaluacion disponible. Consulta tus resultados en el portal.' AS message
         FROM evaluation_context e
         WHERE e.status = 'published'

         UNION ALL

         SELECT
           e.id,
           e.supplier_id,
           'provider:commitments_pending',
           'Compromisos pendientes de aceptar y firmar',
           'Consulta tu evaluacion y acepta y firma los compromisos asignados.'
         FROM evaluation_context e
         WHERE e.status = 'published'
           AND e.has_commitments
           AND e.supplier_response_status IS NULL

         UNION ALL

         SELECT
           e.id,
           e.supplier_id,
           'buyer:commitments_pending',
           'Proveedor con compromisos pendientes',
           CONCAT(
             e.supplier_name,
             ' tiene compromisos pendientes de aceptar y firmar.'
           )
         FROM evaluation_context e
         WHERE e.status = 'published'
           AND e.has_commitments
           AND e.supplier_response_status IS NULL
       )
       INSERT INTO public.notifications (
         supplier_id,
         title,
         message,
         notification_type,
         related_record_id
       )
       SELECT
         e.supplier_id,
         e.title,
         e.message,
         e.event_type,
         e.id
       FROM events e
       WHERE NOT EXISTS (
         SELECT 1
         FROM public.notifications n
         WHERE n.supplier_id = e.supplier_id
           AND n.related_record_id = e.id
           AND n.notification_type = e.event_type
       )`,
      [evaluationId],
    );
  }

  async createEvaluation(user: PortalAuthUser, value: unknown): Promise<Record<string, unknown>> {
    if (!isRecord(value)) throw new BadRequestException('El cuerpo de la evaluación no es válido.');
    const supplierId = stringValue(value.supplierId, 'El proveedor', true);
    const supplier = await this.requireSupplier(supplierId);
    const period = parsePeriod(value.periodType, value.periodStart, value.periodEnd);
    const sellOut = decimalValue(value.sellOutPercentage, 'Sell Out');
    const manualEvaluation = parseManualEvaluation(value.manualEvaluation);
    const commitments = parseCommitments(value.commitments);
    const signers = parseSigners(value.signers);
    const comments = stringValue(value.comments, 'Los comentarios');
    const supplierContactName = stringValue(value.supplierContactName, 'El contacto del proveedor');
    const supplierContactRole = stringValue(value.supplierContactRole, 'El cargo del contacto');
    const supplierEmail = stringValue(value.supplierEmail, 'El correo del proveedor') || supplier.email || '';
    const supplierExtension = stringValue(value.supplierExtension, 'La extensión del proveedor');
    const evaluationId = randomUUID();
    const snapshot = await this.buildSnapshot(
      this.dataSource,
      supplierId,
      period,
      sellOut,
      manualEvaluation,
    );
    const rawManual = isRecord(value.manualEvaluation) ? value.manualEvaluation : null;
    if (rawManual) {
      const ot = rawManual.onTimeRate !== undefined && rawManual.onTimeRate !== null && rawManual.onTimeRate !== '' ? Number(rawManual.onTimeRate) : null;
      const inf = rawManual.inFullRate !== undefined && rawManual.inFullRate !== null && rawManual.inFullRate !== '' ? Number(rawManual.inFullRate) : null;
      if (ot !== null && Number.isFinite(ot)) {
        (snapshot.manualEvaluation as Record<string, unknown>).onTimeRate = ot;
        if (snapshot.otif) (snapshot.otif as Record<string, unknown>).onTimeRate = ot / 100;
      }
      if (inf !== null && Number.isFinite(inf)) {
        (snapshot.manualEvaluation as Record<string, unknown>).inFullRate = inf;
        if (snapshot.otif) (snapshot.otif as Record<string, unknown>).inFullRate = inf / 100;
      }
      if (ot !== null && inf !== null && Number.isFinite(ot) && Number.isFinite(inf) && snapshot.otif) {
        (snapshot.otif as Record<string, unknown>).otif = (ot / 100) * (inf / 100);
      }
    }
    const preparedSigners = await this.writeSignatures(evaluationId, signers);
    const snapshotJson = JSON.stringify(snapshot);

    try {
      await this.dataSource.transaction(async (manager) => {
        await manager.query(
          `INSERT INTO evaluations
            (id, supplier_id, period_type, period_start, period_end, evaluation_date,
             reported_by, buyer_name, buyer_role, supplier_contact_name,
             supplier_contact_role, supplier_email, supplier_extension, score,
             comments, status, created_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, CURRENT_DATE, $6, $7, $8, $9, $10, $11, $12,
                    $13, $14, $15, NOW(), NOW())`,
          [
            evaluationId,
            supplierId,
            period.type,
            period.start,
            period.end,
            user.name,
            user.name,
            user.role === 'buyer' ? 'Comprador' : 'Administrador',
            supplierContactName || null,
            supplierContactRole || null,
            supplierEmail || null,
            supplierExtension || null,
            snapshot.finalScore,
            comments || null,
            snapshot.evaluationStatus,
          ],
        );
        await this.saveCriteria(manager, evaluationId, snapshot, snapshotJson);

        for (const commitment of commitments) {
          const inserted = (await manager.query(
            `INSERT INTO supplier_commitments
              (supplier_id, category, title, status, submitted_at, created_at, updated_at)
             VALUES ($1, $2, $3, 'submitted', NOW(), NOW(), NOW())
             RETURNING id`,
            [supplierId, CATEGORY_DB_VALUE[commitment.category], commitment.title],
          )) as Array<{ id: string }>;
          await manager.query(
            `INSERT INTO evaluation_commitments (evaluation_id, commitment_id)
             VALUES ($1, $2)`,
            [evaluationId, inserted[0].id],
          );
        }

        for (const [index, signer] of preparedSigners.entries()) {
          await manager.query(
            `INSERT INTO evaluation_signatures
              (evaluation_id, signer_name, signer_role, signature_file_path, signature_order)
             VALUES ($1, $2, $3, $4, $5)`,
            [evaluationId, signer.name, `${signer.role} · ${signer.company}`, signer.filePath, index + 1],
          );
        }
        await this.notifyEvaluationEvents(manager, evaluationId);
      });
    } catch (error) {
      await rm(join(this.filesRoot, evaluationId), { recursive: true, force: true });
      throw error;
    }

    return this.getEvaluation(evaluationId, user);
  }

  async listEvaluations(user: PortalAuthUser): Promise<Record<string, unknown>[]> {
    const params: unknown[] = [];
    let condition = '';
    if (user.role === 'provider') {
      if (!user.supplierId) throw new ForbiddenException('El usuario no tiene proveedor asignado.');
      params.push(user.supplierId);
      condition = `WHERE e.supplier_id = $1
        AND (e.status = 'published' OR (
          e.status = 'draft' AND EXISTS (
            SELECT 1 FROM evaluation_commitments ec WHERE ec.evaluation_id = e.id
          )
        ))`;
    }
    const rows = (await this.dataSource.query(
      `SELECT e.id, e.supplier_id, s.name AS supplier_name, e.period_type,
              e.period_start, e.period_end, e.evaluation_date, e.reported_by,
              e.score, e.status, e.created_at, e.updated_at, e.supplier_response_status,
              e.supplier_response_text, e.supplier_response_signer_name,
              e.supplier_response_at,
              EXISTS (SELECT 1 FROM evaluation_commitments ec WHERE ec.evaluation_id = e.id)
                AS has_commitments
       FROM evaluations e
       JOIN suppliers s ON s.id = e.supplier_id
       ${condition}
       ORDER BY e.period_start DESC, e.created_at DESC`,
      params,
    )) as Array<Record<string, unknown>>;
    return rows;
  }

  async getEvaluation(id: string, user: PortalAuthUser): Promise<Record<string, unknown>> {
    uuidValue(id, 'La evaluación');
    const rows = (await this.dataSource.query(
      `SELECT e.*, s.name AS supplier_name
       FROM evaluations e
       JOIN suppliers s ON s.id = e.supplier_id
       WHERE e.id = $1`,
      [id],
    )) as EvaluationRow[];
    const evaluation = rows[0];
    const hasCommitments = evaluation
      ? Boolean(
          (await this.dataSource.query(
            `SELECT 1 FROM evaluation_commitments WHERE evaluation_id = $1 LIMIT 1`,
            [id],
          ))[0],
        )
      : false;
    if (
      !evaluation ||
      (user.role === 'provider' &&
        (evaluation.supplier_id !== user.supplierId ||
          (evaluation.status !== 'published' && !(evaluation.status === 'draft' && hasCommitments))))
    ) {
      throw new NotFoundException('No se encontró la evaluación solicitada.');
    }

    const criteria = (await this.dataSource.query(
      `SELECT category, criterion_name, score, comments
       FROM evaluation_criteria WHERE evaluation_id = $1
       ORDER BY created_at, id`,
      [id],
    )) as Array<{ category: string; criterion_name: string; score: string | null; comments: string | null }>;
    const commitmentRows = (await this.dataSource.query(
      `SELECT sc.id, sc.category, sc.title, sc.description, sc.status, sc.due_date
       FROM evaluation_commitments ec
       JOIN supplier_commitments sc ON sc.id = ec.commitment_id
       WHERE ec.evaluation_id = $1
       ORDER BY sc.category, sc.title`,
      [id],
    )) as Array<Record<string, unknown>>;
    const signatureRows = (await this.dataSource.query(
      `SELECT signer_name, signer_role, signature_file_path, signature_order
       FROM evaluation_signatures
       WHERE evaluation_id = $1
       ORDER BY signature_order, created_at`,
      [id],
    )) as Array<{
      signer_name: string;
      signer_role: string | null;
      signature_file_path: string | null;
      signature_order: number | null;
    }>;
    const signers = await Promise.all(
      signatureRows.map(async (signer) => ({
        name: signer.signer_name,
        role: signer.signer_role,
        signatureData: signer.signature_file_path
          ? await this.readSignature(signer.signature_file_path)
          : null,
        order: signer.signature_order,
      })),
    );

    return {
      ...evaluation,
      criteria,
      metrics: metricsFromCriteria(criteria),
      commitments: commitmentRows,
      signers,
      supplier_response_signature_data: evaluation.supplier_response_signature_file_path
        ? await this.readSignature(evaluation.supplier_response_signature_file_path)
        : null,
    };
  }

  async respondToCommitments(
    id: string,
    user: PortalAuthUser,
    value: unknown,
  ): Promise<Record<string, unknown>> {
    uuidValue(id, 'La evaluación');
    if (!isRecord(value)) {
      throw new BadRequestException('La respuesta a los compromisos no es válida.');
    }
    const decision = value.decision;
    if (decision !== 'accepted' && decision !== 'review_requested') {
      throw new BadRequestException('Selecciona aceptar los compromisos o solicitar una revisión.');
    }
    const responseText = stringValue(value.responseText, 'La respuesta del proveedor', true);
    if (responseText.length > 2000) {
      throw new BadRequestException('La respuesta del proveedor no puede exceder 2,000 caracteres.');
    }
    const signatureData =
      value.signatureData === undefined || value.signatureData === null
        ? ''
        : stringValue(value.signatureData, 'La firma del proveedor');
    if (decision === 'accepted' && !signatureData) {
      throw new BadRequestException('La firma digital es obligatoria para aceptar los compromisos.');
    }
    if (decision === 'review_requested' && signatureData) {
      throw new BadRequestException('La firma solo se requiere para aceptar los compromisos.');
    }
    if (signatureData) validateSignature(signatureData, 1);

    const evaluations = (await this.dataSource.query(
      `SELECT supplier_id, supplier_response_status
       FROM evaluations WHERE id = $1`,
      [id],
    )) as Array<{ supplier_id: string; supplier_response_status: string | null }>;
    const evaluation = evaluations[0];
    if (!evaluation || evaluation.supplier_id !== user.supplierId) {
      throw new NotFoundException('No se encontró la evaluación solicitada.');
    }
    if (evaluation.supplier_response_status) {
      throw new ConflictException('El proveedor ya respondió a estos compromisos.');
    }
    const linkedCommitments = (await this.dataSource.query(
      `SELECT 1 FROM evaluation_commitments WHERE evaluation_id = $1 LIMIT 1`,
      [id],
    )) as Array<Record<string, unknown>>;
    if (!linkedCommitments.length) {
      throw new BadRequestException('La evaluación no tiene compromisos asignados para responder.');
    }

    const signatureFilePath = signatureData
      ? `${id}/supplier-response-${randomUUID()}.png`
      : null;
    const signatureFile = signatureFilePath ? resolve(this.filesRoot, signatureFilePath) : null;
    if (signatureFilePath && signatureFile && !signatureFile.startsWith(`${resolve(this.filesRoot, id)}\\`) &&
        !signatureFile.startsWith(`${resolve(this.filesRoot, id)}/`)) {
      throw new BadRequestException('La ruta de la firma no es válida.');
    }
    if (signatureFile) {
      await mkdir(join(this.filesRoot, id), { recursive: true });
      await writeFile(signatureFile, Buffer.from(signatureData.split(',')[1], 'base64'), {
        flag: 'wx',
      });
    }

    try {
      await this.dataSource.transaction(async (manager) => {
      const updated = (await manager.query(
        `UPDATE evaluations
         SET supplier_response_status = $3,
             supplier_response_text = $4,
             supplier_response_signer_name = $5,
             supplier_response_signature_file_path = $6,
             supplier_response_at = NOW(),
             updated_at = NOW()
         WHERE id = $1 AND supplier_id = $2 AND supplier_response_status IS NULL
         RETURNING id`,
        [id, user.supplierId, decision, responseText, user.name, signatureFilePath],
      )) as Array<{ id: string }>;
      if (!updated.length) {
        throw new ConflictException('El proveedor ya respondió a estos compromisos.');
      }
      await manager.query(
        `INSERT INTO public.notifications (
           supplier_id,
           title,
           message,
           notification_type,
           related_record_id
         )
         SELECT
           e.supplier_id,
           CASE
             WHEN e.supplier_response_status = 'accepted'
             THEN 'Compromisos aceptados y firmados'
             ELSE 'Solicitud de revision de evaluacion'
           END,
           CASE
             WHEN e.supplier_response_status = 'accepted'
             THEN CONCAT(
               'El proveedor ', s.name,
               ' acepto y firmo los compromisos de la evaluacion.'
             )
             ELSE CONCAT(
               'El proveedor ', s.name,
               ' solicito revisar los compromisos de la evaluacion. Consulta el modulo de evaluaciones.'
             )
           END,
           CONCAT(
             recipients.role,
             ':',
             CASE
               WHEN e.supplier_response_status = 'accepted'
               THEN 'commitments_accepted'
               ELSE 'evaluation_review_requested'
             END
           ),
           e.id
         FROM evaluations e
         JOIN suppliers s ON s.id = e.supplier_id
         CROSS JOIN (VALUES ('provider'), ('buyer'))
           AS recipients(role)
         WHERE e.id = $1::uuid
           AND e.supplier_id = $2::uuid
           AND e.supplier_response_status = $3`,
        [id, user.supplierId, decision],
      );
      });

    } catch (error) {
      if (signatureFile) await rm(signatureFile, { force: true });
      throw error;
    }
    return this.getEvaluation(id, user);
  }

  private async requireSupplier(id: string): Promise<SupplierRow> {
    const supplierId = stringValue(id, 'El proveedor', true);
    const rows = (await this.dataSource.query(
      `SELECT id, name, email FROM suppliers WHERE id = $1 AND active = TRUE`,
      [supplierId],
    )) as SupplierRow[];
    if (!rows[0]) throw new NotFoundException('No se encontró el proveedor activo.');
    return rows[0];
  }

  private async buildSnapshot(
    executor: SqlExecutor,
    supplierId: string,
    period: PeriodRange,
    sellOutPercentage: number | null,
    manualInputs: ManualEvaluationInputs,
  ): Promise<Record<string, unknown>> {
    const today = new Date().toISOString().slice(0, 10);
    const orderRows = (await executor.query(
      `SELECT COUNT(*)::int AS count
       FROM purchase_orders
       WHERE supplier_id = $1
         AND order_date >= $2::date
         AND order_date <= LEAST($3::date, CURRENT_DATE)`,
      [supplierId, period.start, period.end],
    )) as Array<{ count: number }>;
    const rows = (await executor.query(
      `SELECT po.expected_delivery_date::date::text AS expected_delivery_date,
              first_receipt.received_date::text AS first_receipt_date,
              pol.quantity_ordered::text AS ordered_quantity,
              COALESCE(first_receipt.received_quantity, 0)::text AS first_receipt_quantity,
              first_receipt.items_match AS first_items_match
       FROM purchase_orders po
       JOIN purchase_order_lines pol ON pol.purchase_order_id = po.id
       LEFT JOIN LATERAL (
         SELECT r.received_at::date AS received_date,
                SUM(rl.quantity_delivered) AS received_quantity,
                CASE
                  WHEN pol.item_id IS NULL OR BOOL_OR(rl.received_item_id IS NULL) THEN NULL
                  WHEN BOOL_AND(BTRIM(rl.received_item_id) = BTRIM(pol.item_id)) THEN TRUE
                  ELSE FALSE
                END AS items_match
         FROM receipts r
         JOIN receipt_lines rl ON rl.receipt_id = r.id
         WHERE r.purchase_order_id = po.id
           AND r.receipt_type = 'final'
           AND r.status IN ('released', 'completed')
           AND r.received_at IS NOT NULL
           AND rl.purchase_order_line_id = pol.id
           AND rl.quantity_delivered > 0
         GROUP BY r.id, r.received_at, r.created_at
         ORDER BY r.received_at, r.created_at, r.id
         LIMIT 1
       ) first_receipt ON TRUE
       WHERE po.supplier_id = $1
         AND po.expected_delivery_date >= $2::date
         AND po.expected_delivery_date <= LEAST($3::date, CURRENT_DATE)
       ORDER BY po.expected_delivery_date, po.id, pol.line_number, pol.id`,
      [supplierId, period.start, period.end],
    )) as PerformanceRow[];
    const metrics: OtifMetrics = calculateOtifMetrics(
      rows.map((row): PerformanceLine => ({
        expectedDeliveryDate: row.expected_delivery_date,
        firstReceiptDate: row.first_receipt_date,
        orderedQuantity: row.ordered_quantity,
        firstReceiptQuantity: row.first_receipt_quantity,
        firstItemsMatch: row.first_items_match,
      })),
    );
    const manualEvaluation = calculateManualEvaluation(metrics.otif, manualInputs);
    const dataPending = {
      itemVerification: metrics.itemVerificationPending > 0,
      otif: metrics.otif === null,
      quality: manualEvaluation.totalQualityCases === null,
      billing: manualInputs.billingIncidents === null,
      returns: manualInputs.returnIncidents === null,
      incidents: manualEvaluation.incidentPercentage === null,
      sellOut: sellOutPercentage === null,
      criticality: manualInputs.criticalityLevel === null,
    };
    const evaluationStatus = Object.values(dataPending).some(Boolean)
      ? 'draft'
      : 'published';

    return {
      asOf: today,
      orderCount: orderRows[0]?.count ?? 0,
      otif: metrics,
      sellOutPercentage,
      criticalityLevel: manualInputs.criticalityLevel,
      manualInputs,
      manualEvaluation,
      dataPending,
      finalScore: manualEvaluation.finalScore,
      classification: manualEvaluation.classification,
      recommendation: manualEvaluation.recommendation,
      evaluationStatus,
    };
  }

  private async saveCriteria(
    manager: EntityManager,
    evaluationId: string,
    snapshot: Record<string, unknown>,
    snapshotJson: string,
  ): Promise<void> {
    const metrics = snapshot.otif as OtifMetrics;
    const manualInputs = snapshot.manualInputs as ManualEvaluationInputs;
    const manualEvaluation = snapshot.manualEvaluation as ReturnType<
      typeof calculateManualEvaluation
    >;
    const sellOut = snapshot.sellOutPercentage;
    const rows: Array<[string, string, number | null, string | null]> = [
      ['operativo', 'Órdenes emitidas', Number(snapshot.orderCount), null],
      ['operativo', 'Líneas evaluadas', metrics.totalLines, null],
      ['operativo', 'Entregas a tiempo', metrics.onTimeLines, null],
      ['operativo', 'Entregas retrasadas', metrics.delayedLines, null],
      ['operativo', 'On Time (%)', metrics.onTimeRate === null ? null : metrics.onTimeRate * 100, null],
      ['operativo', 'Líneas In Full', metrics.initialFullLines, null],
      ['operativo', 'In Full (%)', metrics.inFullRate === null ? null : metrics.inFullRate * 100, null],
      ['operativo', 'OTIF (%)', metrics.otif === null ? null : metrics.otif * 100, null],
      ['operativo', 'Validación de artículo pendiente', null, String(metrics.itemVerificationPending)],
      ['calidad', 'Casos abiertos', manualInputs.openQualityCases, null],
      ['calidad', 'Casos cerrados', manualInputs.closedQualityCases, null],
      ['calidad', 'No. total de casos', manualEvaluation.totalQualityCases, null],
      ['calidad', 'Puntos de calidad', manualEvaluation.qualityPenalty, null],
      ['incidencias', 'Facturación', manualInputs.billingIncidents, null],
      ['incidencias', 'Puntos de facturación', manualEvaluation.billingPenalty, null],
      ['incidencias', 'Devoluciones', manualInputs.returnIncidents, null],
      ['incidencias', 'Puntos de devolución', manualEvaluation.returnPenalty, null],
      ['incidencias', 'No. total de incidencias', manualEvaluation.totalIncidents, null],
      ['incidencias', '% Incidencias', manualEvaluation.incidentPercentage, null],
      ['comercial', 'Sell Out (%)', typeof sellOut === 'number' ? sellOut : null, null],
      [
        'comercial',
        'Criticidad',
        null,
        typeof snapshot.criticalityLevel === 'string'
          ? snapshot.criticalityLevel
          : 'Pendiente de captura.',
      ],
      ['resumen', 'Resultado final', manualEvaluation.finalScore, manualEvaluation.classification],
      ['resumen', 'snapshot', null, snapshotJson],
    ];
    for (const [category, criterionName, score, comments] of rows) {
      await manager.query(
        `INSERT INTO evaluation_criteria (evaluation_id, category, criterion_name, score, comments)
         VALUES ($1, $2, $3, $4, $5)`,
        [evaluationId, category, criterionName, score, comments],
      );
    }
  }

  private async writeSignatures(
    evaluationId: string,
    signers: EvaluationSignerInput[],
  ): Promise<PreparedSigner[]> {
    const directory = join(this.filesRoot, evaluationId);
    const prepared: PreparedSigner[] = signers.map((signer, index) => ({
      ...signer,
      filePath: signer.signatureData
        ? `${evaluationId}/${index + 1}-${randomUUID()}.png`
        : null,
    }));
    const writtenPaths: string[] = [];
    try {
      for (const signer of prepared) {
        if (!signer.signatureData || !signer.filePath) continue;
        const file = resolve(this.filesRoot, signer.filePath);
        if (!file.startsWith(`${directory}\\`) && !file.startsWith(`${directory}/`)) {
          throw new BadRequestException('La ruta de la firma no es válida.');
        }
        await mkdir(directory, { recursive: true });
        writtenPaths.push(signer.filePath);
        await writeFile(file, Buffer.from(signer.signatureData.split(',')[1], 'base64'), {
          flag: 'wx',
        });
      }
      return prepared;
    } catch (error) {
      await this.removeSignatureFiles(evaluationId, writtenPaths);
      throw error;
    }
  }

  private async removeSignatureFiles(
    evaluationId: string,
    filePaths: Array<string | null>,
  ): Promise<void> {
    const directory = resolve(this.filesRoot, evaluationId);
    for (const filePath of filePaths) {
      if (!filePath) continue;
      const file = resolve(this.filesRoot, filePath);
      if (!file.startsWith(`${directory}\\`) && !file.startsWith(`${directory}/`)) {
        throw new BadRequestException('La ruta de la firma no es válida.');
      }
      await rm(file, { force: true });
    }
  }

  private async readSignature(filePath: string): Promise<string | null> {
    const file = resolve(this.filesRoot, filePath);
    const root = `${this.filesRoot}\\`;
    if (!file.startsWith(root) && !file.startsWith(`${this.filesRoot}/`)) {
      throw new BadRequestException('La ruta almacenada de la firma no es válida.');
    }
    try {
      const data = await readFile(file);
      return `data:image/png;base64,${data.toString('base64')}`;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return null;
      }
      throw error;
    }
  }

}
