import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  InternalServerErrorException,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectDataSource } from '@nestjs/typeorm';
import { randomUUID } from 'crypto';
import { createReadStream } from 'fs';
import { Readable } from 'stream';
import { access, mkdir, readFile, rm, writeFile } from 'fs/promises';
import { dirname, extname, resolve, sep } from 'path';
import { DataSource, EntityManager } from 'typeorm';
import { PortalAuthUser } from '../auth/auth.types';
import {
  N8nConsolidatedResponse,
  N8nDocumentFileInput,
  N8nDocumentValidationService,
} from './n8n-document-validation.service';
import {
  compareInvoiceAnalyses,
  InvoiceAnalysis,
  InvoiceMatchEquivalence,
  InvoiceMatchOrder,
  normalizePurchaseOrderNumber,
} from './invoice-order-matcher';

interface ReservationInput {
  date: string;
  time: string;
  orderNumbers: string[];
  selectedLineIdsByOrder: Record<string, string[]>;
}

export interface AppointmentUpload {
  originalname: string;
  mimetype: string;
  size: number;
  buffer: Buffer;
}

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

function parseReservation(
  value: unknown,
  requireLineSelections = false,
): ReservationInput {
  if (!isRecord(value)) {
    throw new BadRequestException('Los datos de la reserva no son válidos.');
  }

  const date = typeof value.date === 'string' ? value.date : '';
  const time = typeof value.time === 'string' ? value.time : '';
  const parsedDate = new Date(`${date}T12:00:00Z`);
  if (
    !/^\d{4}-\d{2}-\d{2}$/.test(date) ||
    Number.isNaN(parsedDate.getTime()) ||
    parsedDate.toISOString().slice(0, 10) !== date
  ) {
    throw new BadRequestException('Selecciona una fecha válida.');
  }
  if (!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time)) {
    throw new BadRequestException('Selecciona un horario válido.');
  }
  const day = parsedDate.getUTCDay();
  const hour = Number(time.slice(0, 2));
  const minute = Number(time.slice(3, 5));
  if (day === 0 || minute !== 0 || hour < 10 || hour > (day === 6 ? 12 : 16)) {
    throw new BadRequestException('Selecciona un horario de atención válido.');
  }
  if (
    !Array.isArray(value.orderNumbers) ||
    value.orderNumbers.length < 1 ||
    value.orderNumbers.length > 10 ||
    value.orderNumbers.some(
      (order) => typeof order !== 'string' || !order.trim() || order.length > 200,
    )
  ) {
    throw new BadRequestException('Selecciona entre 1 y 10 órdenes de compra válidas.');
  }
  const orderNumbers = [...new Set(value.orderNumbers.map((order) => order.trim()))];
  if (orderNumbers.length !== value.orderNumbers.length) {
    throw new BadRequestException('No repitas una orden de compra en la misma cita.');
  }

  const selectedLineIdsByOrder: Record<string, string[]> = {};
  const requestedSelections = isRecord(value.selectedLineIdsByOrder)
    ? value.selectedLineIdsByOrder
    : {};
  for (const [orderNumber, lineIds] of Object.entries(requestedSelections)) {
    if (
      !orderNumbers.includes(orderNumber) ||
      !Array.isArray(lineIds) ||
      lineIds.length < 1 ||
      lineIds.length > 500 ||
      lineIds.some((lineId) =>
        typeof lineId !== 'string' ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(lineId),
      )
    ) {
      throw new BadRequestException('La selección de partidas no es válida.');
    }
    const uniqueLineIds = [...new Set(lineIds.map((lineId) => lineId.trim()))];
    if (uniqueLineIds.length !== lineIds.length) {
      throw new BadRequestException(`No repitas partidas de la orden ${orderNumber}.`);
    }
    selectedLineIdsByOrder[orderNumber] = uniqueLineIds;
  }
  return { date, time, orderNumbers, selectedLineIdsByOrder };
}

@Injectable()
export class AppointmentsService {
  private readonly filesRoot: string;

  constructor(
    @InjectDataSource()
    private readonly dataSource: DataSource,
    config: ConfigService,
    private readonly n8nValidation: N8nDocumentValidationService = new N8nDocumentValidationService(),
  ) {
    this.filesRoot = resolve(
      process.cwd(),
      config?.get<string>('APPOINTMENT_FILES_DIR', 'storage/appointments') ||
      'storage/appointments',
    );
  }

  async list(user: PortalAuthUser): Promise<Record<string, unknown>[]> {
    if (user.role === 'provider' && !user.supplierId) {
      throw new ForbiddenException('Tu usuario no tiene un proveedor asignado.');
    }
    if (user.role !== 'provider' && !['admin', 'buyer', 'cedis'].includes(user.role)) {
      throw new ForbiddenException('No puedes consultar las citas.');
    }
    const rows = (await this.dataSource.query(
      `SELECT b.id::text AS id, b.supplier_id::text AS supplier_id,
              s.name AS supplier_name, b.order_numbers, b.appointment_date::text AS date,
              b.appointment_time::text AS time, b.status, b.validation_result, b.validation_error, b.created_at
       FROM portal_appointment_bookings b
       JOIN suppliers s ON s.id = b.supplier_id
       WHERE ($1::uuid IS NULL OR b.supplier_id = $1::uuid)
         AND b.status IN (
           'confirmed',
           'cancelled',
           'pending_document_validation',
           'pending_document_review',
           'validation_error'
         )
       ORDER BY b.appointment_date, b.appointment_time, b.created_at`,
      [user.role === 'provider' ? user.supplierId : null],
    )) as Array<Record<string, unknown>>;
    if (!rows.length) return rows;

    const bookingIds = rows.map((row) => String(row.id));
    const documents = (await this.dataSource.query(
      `SELECT id::text AS id, booking_id::text AS booking_id,
              file_name, mime_type, file_size, created_at
       FROM portal_appointment_documents
       WHERE booking_id = ANY($1::uuid[])
       ORDER BY created_at, id`,
      [bookingIds],
    )) as Array<Record<string, unknown> & { booking_id: string }>;
    const receipts = (await this.dataSource.query(
      `SELECT booking_id::text AS booking_id, order_number, status, receipt_data
       FROM portal_appointment_receipts
       WHERE booking_id = ANY($1::uuid[])
       ORDER BY order_number`,
      [bookingIds],
    )) as Array<Record<string, unknown> & { booking_id: string }>;

    return rows.map((row) => {
      const id = String(row.id);
      return {
        ...row,
        documents: documents
          .filter((document) => document.booking_id === id)
          .map((document) => ({
            id: document.id,
            name: document.file_name,
            mimeType: document.mime_type,
            size: Number(document.file_size),
            createdAt: document.created_at,
            downloadPath: `/appointments/${id}/documents/${document.id}`,
          })),
        receipts: receipts
          .filter((receipt) => receipt.booking_id === id)
          .map((receipt) => ({
            orderNumber: receipt.order_number,
            status: receipt.status,
            data: receipt.receipt_data,
          })),
      };
    });
  }

  async activity(user: PortalAuthUser): Promise<Record<string, unknown>> {
    if (user.role === 'provider' && !user.supplierId) {
      throw new ForbiddenException('Tu usuario no tiene un proveedor asignado.');
    }
    if (!['provider', 'admin', 'buyer', 'cedis'].includes(user.role)) {
      throw new ForbiddenException('No puedes consultar el historial de citas.');
    }
    const supplierId = user.role === 'provider' ? user.supplierId : null;
    try {
      const summary = await this.dataSource.query(
        `SELECT a.supplier_id::text AS supplier_id, s.name AS supplier_name,
                COUNT(*) FILTER (WHERE action = 'confirmed')::int AS appointments,
                COUNT(*) FILTER (WHERE action IN ('rescheduled', 'reschedule_rejected'))::int AS reschedules,
                COUNT(*) FILTER (WHERE action = 'cancelled')::int AS cancellations
         FROM portal_appointment_activity a
         JOIN suppliers s ON s.id = a.supplier_id
         WHERE ($1::uuid IS NULL OR a.supplier_id = $1::uuid)
         GROUP BY a.supplier_id, s.name
         ORDER BY s.name`,
        [supplierId],
      ) as Array<Record<string, unknown>>;
      const events = await this.dataSource.query(
        `SELECT a.id::text AS id, a.booking_id::text AS booking_id,
                a.supplier_id::text AS supplier_id, s.name AS supplier_name,
                b.order_numbers, a.action, a.actor_role, a.actor_name,
                a.previous_date::text AS previous_date,
                a.previous_time::text AS previous_time,
                a.new_date::text AS new_date, a.new_time::text AS new_time,
                a.reason, a.created_at
         FROM portal_appointment_activity a
         JOIN suppliers s ON s.id = a.supplier_id
         JOIN portal_appointment_bookings b ON b.id = a.booking_id
         WHERE ($1::uuid IS NULL OR a.supplier_id = $1::uuid)
         ORDER BY a.created_at DESC
         LIMIT 500`,
        [supplierId],
      ) as Array<Record<string, unknown>>;
      return { summary, events };
    } catch (error) {
      const code = postgresErrorCode(error);
      if (code === '42703' || code === '42P01') {
        throw new ServiceUnavailableException(
          'No está disponible el historial de citas. Verifica que se aplicaron 20261124_add_portal_appointment_bookings.sql y 20261201_add_appointment_activity.sql en la misma base de datos del backend y reinícialo.',
        );
      }
      throw error;
    }
  }

  async notifications(user: PortalAuthUser): Promise<Record<string, unknown>[]> {
    if (!['admin', 'buyer', 'cedis'].includes(user.role)) {
      throw new ForbiddenException('No tienes permiso para consultar estas notificaciones.');
    }
    return await this.dataSource.query(
      `SELECT notifications.id, notifications.activity_id,
              notifications.recipient_role, notifications.title,
              notifications.message, notifications.read_at, notifications.created_at,
              notifications.supplier_id, notifications.supplier_name,
              notifications.order_numbers
       FROM (
         SELECT n.id::text AS id, n.activity_id::text AS activity_id,
                n.recipient_role, n.title, n.message, n.read_at, n.created_at,
                a.supplier_id::text AS supplier_id, s.name AS supplier_name,
                b.order_numbers
         FROM portal_appointment_notifications n
         JOIN portal_appointment_activity a ON a.id = n.activity_id
         JOIN suppliers s ON s.id = a.supplier_id
         JOIN portal_appointment_bookings b ON b.id = a.booking_id
         WHERE n.recipient_role = $1
         UNION ALL
         SELECT n.id::text AS id, NULL::text AS activity_id,
                n.recipient_role, n.title, n.message, n.read_at, n.created_at,
                n.supplier_id::text AS supplier_id, s.name AS supplier_name,
                ARRAY[n.po_number]::text[] AS order_numbers
         FROM purchase_order_commitment_date_notifications n
         JOIN suppliers s ON s.id = n.supplier_id
         WHERE n.recipient_role = $1
       ) notifications
       ORDER BY notifications.created_at DESC
       LIMIT 100`,
      [user.role],
    ) as Array<Record<string, unknown>>;
  }

  async markNotificationRead(
    user: PortalAuthUser,
    notificationId: string,
  ): Promise<{ read: boolean }> {
    if (!['admin', 'buyer', 'cedis'].includes(user.role)) {
      throw new ForbiddenException('No tienes permiso para actualizar estas notificaciones.');
    }
    this.requireUuid(notificationId, 'La notificación');
    const rows = await this.dataSource.query(
      `UPDATE portal_appointment_notifications
       SET read_at = COALESCE(read_at, NOW())
       WHERE id = $1::uuid AND recipient_role = $2
       RETURNING id`,
      [notificationId, user.role],
    ) as Array<{ id: string }>;
    if (!rows.length) {
      const commitmentRows = await this.dataSource.query(
        `UPDATE purchase_order_commitment_date_notifications
         SET read_at = COALESCE(read_at, NOW())
         WHERE id = $1::uuid AND recipient_role = $2
         RETURNING id`,
        [notificationId, user.role],
      ) as Array<{ id: string }>;
      if (!commitmentRows.length) throw new NotFoundException('No se encontró la notificación.');
    }
    return { read: true };
  }

  async availability(user: PortalAuthUser, dateValue: unknown): Promise<{ occupiedTimes: string[] }> {
    this.requireProvider(user);
    const date = this.parseDate(dateValue);
    const rows = (await this.dataSource.query(
      `SELECT DISTINCT appointment_time::text AS time
       FROM portal_appointment_bookings
       WHERE appointment_date = $1::date
         AND (
           status IN ('confirmed', 'pending_document_validation', 'pending_document_review', 'validation_error') OR
           (status = 'reserved' AND expires_at > NOW())
         )`,
      [date],
    )) as Array<{ time: string }>;
    return { occupiedTimes: rows.map((row) => row.time.slice(0, 5)) };
  }

  async activeReservation(user: PortalAuthUser): Promise<{ reservation: Record<string, unknown> | null }> {
    const supplierId = this.requireProvider(user);
    const rows = (await this.dataSource.query(
      `SELECT id::text AS id, supplier_id::text AS supplier_id, order_numbers,
              validation_result->'selectedLineIdsByOrder' AS "selectedLineIdsByOrder",
              appointment_date::text AS date, appointment_time::text AS time,
              expires_at::text AS "expiresAt"
       FROM portal_appointment_bookings
       WHERE supplier_id = $1::uuid
         AND status = 'reserved'
         AND expires_at > NOW()
       ORDER BY created_at DESC
       LIMIT 1`,
      [supplierId],
    )) as Array<Record<string, unknown>>;
    return { reservation: rows[0] ?? null };
  }

  async reserve(user: PortalAuthUser, value: unknown): Promise<Record<string, unknown>> {
    const supplierId = this.requireProvider(user);
    const input = parseReservation(value, true);
    const expectedOrders = (await this.dataSource.query(
      `SELECT DISTINCT po_number FROM purchase_orders
       WHERE supplier_id = $1 AND po_number = ANY($2::text[])`,
      [supplierId, input.orderNumbers],
    )) as Array<{ po_number: string }>;
    if (expectedOrders.length !== input.orderNumbers.length) {
      throw new BadRequestException('Una o más órdenes no pertenecen a tu proveedor.');
    }
    const requestedLineIds = Object.values(input.selectedLineIdsByOrder).flat();
    const selectedLines = (await this.dataSource.query(
      `SELECT po.po_number AS order_number, pol.id::text AS line_id
       FROM purchase_orders po
       JOIN purchase_order_lines pol ON pol.purchase_order_id = po.id
       WHERE po.supplier_id = $1::uuid
         AND po.po_number = ANY($2::text[])
         AND pol.id = ANY($3::uuid[])`,
      [supplierId, input.orderNumbers, requestedLineIds],
    )) as Array<{ order_number: string; line_id: string }>;
    const availableLineIdsByOrder = new Map<string, Set<string>>();
    for (const line of selectedLines) {
      const lineIds = availableLineIdsByOrder.get(line.order_number) || new Set<string>();
      lineIds.add(line.line_id);
      availableLineIdsByOrder.set(line.order_number, lineIds);
    }
    for (const [orderNumber, lineIds] of Object.entries(input.selectedLineIdsByOrder)) {
      const availableLineIds = availableLineIdsByOrder.get(orderNumber);
      if (!availableLineIds || lineIds.some((lineId) => !availableLineIds.has(lineId))) {
        throw new BadRequestException(
          `Una o más partidas seleccionadas no pertenecen a la orden ${orderNumber}.`,
        );
      }
    }
    const id = randomUUID();
    try {
      return await this.dataSource.transaction(async (manager) => {
        await manager.query(
          `SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))`,
          [input.date, input.time],
        );
        for (const orderNumber of [...input.orderNumbers].sort()) {
          await manager.query(
            `SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))`,
            [supplierId, orderNumber],
          );
        }
        const lockedOrders = (await manager.query(
          `SELECT po.po_number, po.status
           FROM purchase_orders po
           WHERE po.supplier_id = $1::uuid
             AND po.po_number = ANY($2::text[])
           ORDER BY po.po_number
           FOR UPDATE`,
          [supplierId, input.orderNumbers],
        )) as Array<{ po_number: string; status: string }>;
        if (lockedOrders.length !== input.orderNumbers.length) {
          throw new BadRequestException(
            'Una o más órdenes no pertenecen a tu proveedor.',
          );
        }
        const terminalOrder = lockedOrders.find((order) =>
          ['closed', 'delivered', 'received_pending_billing'].includes(
            order.status.toLowerCase(),
          ),
        );
        if (terminalOrder) {
          throw new ConflictException(
            `La orden ${terminalOrder.po_number} está cerrada o entregada y no admite nuevas citas.`,
          );
        }
        await manager.query(
          `UPDATE portal_appointment_bookings
           SET status = 'expired', updated_at = NOW()
           WHERE appointment_date = $1::date AND appointment_time = $2::time
             AND status = 'reserved' AND expires_at <= NOW()`,
          [input.date, input.time],
        );
        const activeOrders = (await manager.query(
          `SELECT orders.order_number
           FROM portal_appointment_bookings b
           CROSS JOIN LATERAL unnest(b.order_numbers) AS orders(order_number)
           WHERE b.supplier_id = $1 AND orders.order_number = ANY($2::text[])
             AND (b.status IN ('confirmed', 'pending_document_validation', 'pending_document_review', 'validation_error') OR
                  (b.status = 'reserved' AND b.expires_at > NOW()))
           LIMIT 1`,
          [supplierId, input.orderNumbers],
        )) as Array<{ order_number: string }>;
        if (activeOrders.length) {
          throw new ConflictException(
            `La orden ${activeOrders[0].order_number} ya tiene una cita o una solicitud en curso.`,
          );
        }
        const inserted = (await manager.query(
          `INSERT INTO portal_appointment_bookings
             (id, supplier_id, order_numbers, appointment_date, appointment_time,
                status, expires_at, validation_result, created_at, updated_at)
           VALUES ($1::uuid, $2::uuid, $3::text[], $4::date, $5::time,
                     'reserved', NOW() + INTERVAL '8 minutes',
                     jsonb_build_object('selectedLineIdsByOrder', $6::jsonb), NOW(), NOW())
           RETURNING id::text AS id, expires_at`,
            [
              id,
              supplierId,
              input.orderNumbers,
              input.date,
              input.time,
              JSON.stringify(input.selectedLineIdsByOrder),
            ],
        )) as Array<{ id: string; expires_at: Date | string }>;
        return { id: inserted[0].id, expiresAt: inserted[0].expires_at };
      });
    } catch (error) {
      if (
        typeof error === 'object' &&
        error !== null &&
        'code' in error &&
        error.code === '23505'
      ) {
        throw new ConflictException('Ese horario acaba de ser reservado. Selecciona otro horario disponible.');
      }
      throw error;
    }
  }

  async confirm(
    user: PortalAuthUser,
    id: string,
    value: unknown,
    files: AppointmentUpload[],
  ): Promise<Record<string, unknown>> {
    const supplierId = this.requireProvider(user);
    this.requireUuid(id, 'La reserva');
    const uploads = this.validateAppointmentFiles(files);
    if (!isRecord(value)) {
      throw new BadRequestException('Los datos del prerecibo no son válidos.');
    }
    const notes = typeof value.notes === 'string' ? value.notes.trim() : '';
    const invoiceType =
      value.invoiceType === 'Factura de reemplazo'
        ? 'Factura de reemplazo'
        : 'Factura de entrega';
    const writtenFiles: string[] = [];

    const validationAttemptId = randomUUID();
    let booking: Record<string, unknown> & { order_numbers: string[] };
    let documents: Array<Record<string, unknown>> = [];

    // Etapa 1: Guardar documentos y pasar a pending_document_validation (transacción corta)
    try {
      const stage1 = await this.dataSource.transaction(async (manager) => {
        const rawRows = await manager.query(
          `UPDATE portal_appointment_bookings
           SET status = 'pending_document_validation',
               validation_status = 'pending',
               validation_error = NULL,
               validation_attempt_id = $3::uuid,
               updated_at = NOW()
           WHERE id = $1::uuid AND supplier_id = $2::uuid
             AND status = 'reserved' AND expires_at > NOW()
           RETURNING id::text AS id, supplier_id::text AS supplier_id,
                     order_numbers, validation_result, appointment_date::text AS date,
                     appointment_time::text AS time, status`,
          [id, supplierId, validationAttemptId],
        );
        const rows = (Array.isArray(rawRows?.[0]) ? rawRows[0] : rawRows) as Array<
          Record<string, unknown> & { order_numbers: string[] }
        >;
        const lockedBooking = rows[0];
        if (!lockedBooking) {
          throw new ConflictException(
            'La reserva venció o ya no está disponible. Selecciona nuevamente fecha y hora.',
          );
        }

        const savedDocs: Array<Record<string, unknown>> = [];
        for (const upload of uploads) {
          const extension = extname(upload.originalname).toLowerCase();
          const documentId = randomUUID();
          const relativePath = `${supplierId}/${id}/${documentId}${extension}`;
          const fullPath = this.resolveStoredFilePath(relativePath);
          await mkdir(dirname(fullPath), { recursive: true });
          await writeFile(fullPath, upload.buffer, { flag: 'wx' });
          writtenFiles.push(fullPath);

          const inserted = (await manager.query(
            `INSERT INTO portal_appointment_documents
               (id, booking_id, supplier_id, file_name, mime_type, file_size, file_path)
             VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5, $6, $7)
             RETURNING id::text AS id, file_name, mime_type, file_size, created_at`,
            [
              documentId,
              id,
              supplierId,
              this.safeOriginalFileName(upload.originalname),
              extension === '.pdf' ? 'application/pdf' : 'application/xml',
              upload.size,
              relativePath,
            ],
          )) as Array<Record<string, unknown>>;
          savedDocs.push({
            id: inserted[0].id,
            name: inserted[0].file_name,
            mimeType: inserted[0].mime_type,
            size: Number(inserted[0].file_size),
            createdAt: inserted[0].created_at,
            downloadPath: `/appointments/${id}/documents/${inserted[0].id}`,
          });
        }

        return { booking: lockedBooking, documents: savedDocs };
      });

      booking = stage1.booking;
      documents = stage1.documents;
    } catch (error) {
      await Promise.all(writtenFiles.map((file) => rm(file, { force: true })));
      throw error;
    }

    const n8nFiles: N8nDocumentFileInput[] = uploads.map((u) => ({
      fileName: this.safeOriginalFileName(u.originalname),
      buffer: u.buffer,
    }));

    return this.executeDocumentValidation({
      bookingId: id,
      validationAttemptId,
      supplierId,
      booking,
      documents,
      n8nFiles,
      notes,
      invoiceType,
      actor: user,
    });
  }

  async retryValidation(
    user: PortalAuthUser,
    id: string,
    approvedEquivalence = false,
  ): Promise<Record<string, unknown>> {
    let supplierId: string;

    if (approvedEquivalence && user.role === 'admin') {
      this.requireUuid(id, 'La cita');

      const authorizedRows = await this.dataSource.query(
        `SELECT supplier_id::text AS supplier_id
         FROM portal_appointment_bookings
         WHERE id = $1::uuid`,
        [id],
      ) as Array<{ supplier_id: string }>;

      if (!authorizedRows[0]) {
        throw new NotFoundException('No se encontro la cita.');
      }

      supplierId = authorizedRows[0].supplier_id;
    } else {
      supplierId = this.requireProvider(user);
    }
    this.requireUuid(id, 'La cita');

    const rawBookingRows = await this.dataSource.query(
      `SELECT id::text AS id, supplier_id::text AS supplier_id,
              order_numbers, validation_result, appointment_date::text AS date,
              appointment_time::text AS time, status
       FROM portal_appointment_bookings
       WHERE id = $1::uuid AND supplier_id = $2::uuid`,
      [id, supplierId],
    );
    const bookingRows = (Array.isArray(rawBookingRows?.[0])
      ? rawBookingRows[0]
      : rawBookingRows) as Array<
        Record<string, unknown> & { order_numbers: string[]; status: string }
      >;
    const storedBooking = bookingRows[0];
    if (!storedBooking) {
      throw new NotFoundException('No se encontró la cita solicitada.');
    }
    if (storedBooking.status !== 'validation_error' && !(approvedEquivalence && storedBooking.status === 'pending_document_review')) {
      throw new ConflictException(
        `Solo se puede reintentar una cita en estado validation_error (estado actual: ${storedBooking.status}).`,
      );
    }

    const docRows = (await this.dataSource.query(
      `SELECT id::text AS id, file_name, mime_type, file_size, file_path, created_at
       FROM portal_appointment_documents
       WHERE booking_id = $1::uuid AND supplier_id = $2::uuid
       ORDER BY created_at ASC`,
      [id, supplierId],
    )) as Array<{
      id: string;
      file_name: string;
      mime_type: string;
      file_size: number;
      file_path: string;
      created_at: string;
    }>;

    if (!docRows.length) {
      const errorMessage = 'No hay documentos guardados para reintentar la validación.';
      if (storedBooking.status === 'validation_error') {
          await this.retainRetryValidationError(id, supplierId, errorMessage);
        } else {
          throw new BadRequestException(errorMessage);
        }
      throw new BadRequestException(`${errorMessage} La cita conserva el estado validation_error.`);
    }

    const documents: Array<Record<string, unknown>> = [];
    const n8nFiles: N8nDocumentFileInput[] = [];
    for (const doc of docRows) {
      let buffer: Buffer;
      try {
        const fullPath = this.resolveStoredFilePath(doc.file_path);
        buffer = await readFile(fullPath);
        if (!buffer.length) throw new Error('El archivo está vacío.');
      } catch {
        const errorMessage = `No se pudo leer el documento "${doc.file_name}" para reintentar la validación.`;
        if (storedBooking.status === 'validation_error') {
          await this.retainRetryValidationError(id, supplierId, errorMessage);
        } else {
          throw new BadRequestException(errorMessage);
        }
        throw new BadRequestException(
          `${errorMessage} La cita conserva el estado validation_error.`,
        );
      }
      n8nFiles.push({ fileName: doc.file_name, buffer });
      documents.push({
        id: doc.id,
        name: doc.file_name,
        mimeType: doc.mime_type,
        size: Number(doc.file_size),
        createdAt: doc.created_at,
        downloadPath: `/appointments/${id}/documents/${doc.id}`,
      });
    }

    const validationAttemptId = randomUUID();
    const rawRows = await this.dataSource.query(
      `UPDATE portal_appointment_bookings
       SET status = 'pending_document_validation',
           validation_status = 'pending',
           validation_error = NULL,
           validation_attempt_id = $3::uuid,
           updated_at = NOW()
       WHERE id = $1::uuid
         AND supplier_id = $2::uuid
         AND status = $4
       RETURNING id::text AS id, supplier_id::text AS supplier_id,
                 order_numbers, validation_result, appointment_date::text AS date,
                 appointment_time::text AS time, status`,
      [id, supplierId, validationAttemptId, storedBooking.status],
    );
    const rows = (Array.isArray(rawRows?.[0]) ? rawRows[0] : rawRows) as Array<
      Record<string, unknown> & { order_numbers: string[] }
    >;
    const booking = rows[0];
    if (!booking) {
      const existing = (await this.dataSource.query(
        `SELECT status FROM portal_appointment_bookings WHERE id = $1::uuid AND supplier_id = $2::uuid`,
        [id, supplierId],
      )) as Array<{ status: string }>;
      if (!existing[0]) {
        throw new NotFoundException('No se encontró la cita solicitada.');
      }
      throw new ConflictException(
        `Solo se puede reintentar una cita en estado validation_error (estado actual: ${existing[0].status}).`,
      );
    }

    return this.executeDocumentValidation({
      bookingId: id,
      validationAttemptId,
      supplierId,
      booking,
      documents,
      n8nFiles,
      notes: '',
      invoiceType: 'Factura de entrega',
      actor: user,
    });
  }

  private async retainRetryValidationError(
    bookingId: string,
    supplierId: string,
    errorMessage: string,
  ): Promise<void> {
    const rawRows = await this.dataSource.query(
      `UPDATE portal_appointment_bookings
       SET status = 'validation_error',
           validation_status = 'error',
           validation_error = $3,
           updated_at = NOW()
       WHERE id = $1::uuid
         AND supplier_id = $2::uuid
         AND status = 'validation_error'
       RETURNING id::text AS id`,
      [bookingId, supplierId, errorMessage],
    );
    const rows = Array.isArray(rawRows?.[0]) ? rawRows[0] : rawRows;
    if (!rows?.[0]) {
      throw new ConflictException(
        'La cita cambió de estado mientras se comprobaban sus documentos. No se inició un nuevo intento.',
      );
    }
  }

  private normalizeCode(value: unknown): string {
    return typeof value === 'string' || typeof value === 'number'
      ? String(value).trim().toUpperCase()
      : '';
  }

  private async executeDocumentValidation(params: {
    bookingId: string;
    validationAttemptId?: string;
    supplierId: string;
    booking: Record<string, unknown> & { order_numbers: string[] };
    documents: Array<Record<string, unknown>>;
    n8nFiles: N8nDocumentFileInput[];
    notes: string;
    invoiceType: string;
    actor?: PortalAuthUser;
  }): Promise<Record<string, unknown>> {
    const {
      bookingId,
      validationAttemptId = randomUUID(),
      supplierId,
      booking,
      documents,
      n8nFiles,
      notes,
      invoiceType,
      actor,
    } = params;
    const selectedOrders = (Array.isArray(booking.order_numbers) ? booking.order_numbers : [])
      .map((oc) => typeof oc === 'string' ? oc.trim() : '')
      .filter(Boolean);
    const storedValidationResult = isRecord(booking.validation_result)
      ? booking.validation_result
      : {};
    const selectedLineIdsByOrder = isRecord(storedValidationResult.selectedLineIdsByOrder)
      ? Object.fromEntries(
          Object.entries(storedValidationResult.selectedLineIdsByOrder)
            .filter((entry): entry is [string, string[]] =>
              Array.isArray(entry[1]) &&
              entry[1].every((lineId) => typeof lineId === 'string'),
            )
            .map(([orderNumber, lineIds]) => [orderNumber, lineIds]),
        )
      : {};

    // Etapa 2: Llamar a n8n fuera de transacción SQL
    let n8nResult: N8nConsolidatedResponse;
    try {
      n8nResult = await this.n8nValidation.validateDocuments({
        bookingId,
        validationAttemptId,
        supplierId,
        orderNumbers: selectedOrders,
        files: n8nFiles,
      });
    } catch (error) {
      const errMsg = error instanceof Error ? error.message : 'Error de comunicación con n8n.';
      const rawErrUpdated = await this.dataSource.query(
        `UPDATE portal_appointment_bookings
         SET status = 'validation_error',
             validation_status = 'error',
             validation_error = $2,
             updated_at = NOW()
         WHERE id = $1::uuid
           AND status = 'pending_document_validation'
           AND validation_attempt_id = $3::uuid
         RETURNING id::text AS id`,
        [bookingId, errMsg, validationAttemptId],
      );
      const errUpdated = Array.isArray(rawErrUpdated?.[0]) ? rawErrUpdated[0] : rawErrUpdated;
      if (!errUpdated?.[0]) {
        throw new ConflictException(
          'La cita cambió de estado o pertenece a otro intento de validación.',
        );
      }
      return {
        ...booking,
        status: 'validation_error',
        validationStatus: 'error',
        validationError: errMsg,
        analyzedInvoicesCount: 0,
        selectedOrdersCount: selectedOrders.length,
        confirmedOrders: [],
        releasedOrders: [],
        inconsistencies: [errMsg],
        releaseReasons: {},
        documents,
        receipts: [],
      };
    }

    // Etapa 3: Comparar únicamente contra las OCs reservadas en la cita.
    return this.dataSource.transaction(async (manager) => {
      const inconsistencies: string[] = [...n8nResult.inconsistencias];
      const documentStatus = n8nResult.estadoGeneral.trim().toUpperCase();
      if (!['VALIDADO', 'DOCUMENTAL_VALIDADO'].includes(documentStatus)) {
        inconsistencies.push(`Estado documental n8n: ${n8nResult.estadoGeneral}`);
      }
      const {
        otherCommittedByLine,
        linesByOc,
        unauthorizedOrdersSet,
        ambiguousOrderNumbers,
      } =
        await this.getPurchaseOrderComparisonContext(manager, {
          supplierId,
          orderNumbers: selectedOrders,
          excludeBookingId: bookingId,
        });

      for (const ocKey of unauthorizedOrdersSet) {
        inconsistencies.push(`La OC reservada ${ocKey} no pertenece al proveedor de la cita.`);
      }

      for (const key of ambiguousOrderNumbers) {
        inconsistencies.push(`Hay varias órdenes de compra registradas con el formato normalizado ${key}.`);
      }

      const supplierRows = (await manager.query(
        `SELECT rfc FROM suppliers WHERE id = $1::uuid`,
        [supplierId],
      )) as Array<{ rfc: string | null }>;
      if (!supplierRows[0]) {
        throw new NotFoundException('No se encontró el proveedor de la cita.');
      }

      const equivalenceRows = (await manager.query(
        `SELECT supplier_item_code, ganon_item_code, status
         FROM supplier_item_code_equivalences
         WHERE supplier_id = $1::uuid`,
        [supplierId],
      )) as Array<{
        supplier_item_code: string;
        ganon_item_code: string;
        status: 'pending' | 'approved';
      }>;
      const equivalences: InvoiceMatchEquivalence[] = equivalenceRows.map((row) => ({
        supplierItemCode: row.supplier_item_code,
        ganonItemCode: row.ganon_item_code,
        status: row.status,
      }));

      const invoices = n8nResult.analyses?.length
        ? n8nResult.analyses
        : this.buildLegacyInvoiceAnalyses(n8nResult);
      if (!invoices.length) {
        inconsistencies.push('n8n no entregó facturas con partidas para comparar.');
      }

      const duplicateInvoiceIdentities = await this.findDuplicateInvoiceIdentities(
        manager,
        supplierId,
        bookingId,
        invoices,
      );
      const reservedOrders: InvoiceMatchOrder[] = selectedOrders.map((orderNumber) => {
        const key = normalizePurchaseOrderNumber(orderNumber);
        const allRows = linesByOc.get(key) || [];
        const selectedLineIds = selectedLineIdsByOrder[orderNumber];
        const rows = selectedLineIds
          ? allRows.filter((row) => selectedLineIds.includes(row.line_id))
          : allRows;
        if (selectedLineIds && rows.length !== selectedLineIds.length) {
          inconsistencies.push(
            `No se encontraron todas las partidas seleccionadas para la OC ${orderNumber}.`,
          );
        }
        return {
          orderNumber,
          lines: rows.map((row) => {
            const ordered = Number(row.quantity_ordered || 0);
            const physical = Number(row.physical_delivered || 0);
            const committed = otherCommittedByLine.get(row.line_id) || 0;
            return {
              orderNumber,
              lineId: row.line_id,
              lineNumber: row.line_number !== null && row.line_number !== undefined ? Number(row.line_number) : null,
              itemCode: row.item_name,
              description: row.description,
              unit: row.unit,
              unitPrice: row.unit_price,
              quantityOrdered: row.quantity_ordered,
              physicalDelivered: row.physical_delivered,
              committedQuantity: committed,
              availableQuantity: Math.max(0, ordered - physical - committed),
            };
          }),
        };
      });
      for (const order of reservedOrders) {
        if (!order.lines.length) {
          inconsistencies.push(
            `No se encontraron partidas de la OC reservada ${order.orderNumber} en el portal.`,
          );
        }
      }

      const comparison = compareInvoiceAnalyses({
        expectedSupplierRfc: supplierRows[0].rfc,
        reservedOrders,
        invoices,
        equivalences,
        duplicateInvoiceIdentities,
        duplicateDetected: n8nResult.duplicados.length > 0,
        documentInconsistencies: inconsistencies,
      });
      const proposedList = Array.isArray(comparison.proposedEquivalences)
        ? comparison.proposedEquivalences
        : [];
      console.info(
        `Validación documental booking=${bookingId}: status=${comparison.status}, propuestas=${proposedList.length} (${proposedList.map((p) => `${p.supplierItemCode}->${p.ganonItemCode}:${p.unitConversionFactor ?? 'null'}`).join(', ')})`,
      );
      await this.persistProposedEquivalences(
        manager,
        supplierId,
        proposedList,
      );
      if (unauthorizedOrdersSet.size || ambiguousOrderNumbers.size ||
          inconsistencies.some((message) => message.includes('partidas seleccionadas'))) {
        comparison.status = 'blocked';
        comparison.confirmedOrders = [];
        comparison.releasedOrders = [];
        comparison.documentedLinesByOrder = {};
        comparison.reviewReason = [...new Set(inconsistencies)].join(' ');
      }
      const finalStatus = comparison.status;
      const confirmedOrders = finalStatus === 'validated' ? comparison.confirmedOrders : [];
      const releasedOrders = finalStatus === 'validated' ? comparison.releasedOrders : [];
      const documentedLinesByOrder = comparison.documentedLinesByOrder;
      const comparisonInconsistencies = comparison.inconsistencies as string[];
      const releaseReasons: Record<string, string> = Object.fromEntries(
        releasedOrders.map((orderNumber) => [
          orderNumber,
          'La OC reservada no aparece en los documentos validados.',
        ]),
      );

      if (finalStatus !== 'validated' || confirmedOrders.length === 0) {
        const reviewInconsistencies = [...new Set([
          ...comparisonInconsistencies,
          ...inconsistencies,
        ])];
        const validationPayload = {
          estadoGeneral: n8nResult.estadoGeneral,
          siguienteEtapa: n8nResult.siguienteEtapa,
          selectedLineIdsByOrder,
          comparison,
          inconsistencies: reviewInconsistencies,
          inconsistenciasDetalle: n8nResult.inconsistenciasDetalle || [],
          documentedLinesByOrder: {},
        };
        if (
          finalStatus === 'review_required' &&
          !duplicateInvoiceIdentities.length &&
          !n8nResult.duplicados.length
        ) {
          await this.persistInvoiceIdentities(manager, supplierId, bookingId, invoices, 'review_required');
        }
        const rawReviewUpdated = await manager.query(
          `UPDATE portal_appointment_bookings
           SET status = 'pending_document_review',
               validation_status = 'review_required',
               validation_result = $2::jsonb,
               validation_error = NULL,
               validated_at = NOW(),
               updated_at = NOW()
           WHERE id = $1::uuid
             AND status = 'pending_document_validation'
             AND validation_attempt_id = $3::uuid
           RETURNING id::text AS id`,
          [bookingId, JSON.stringify(validationPayload), validationAttemptId],
        );
        const reviewUpdated = Array.isArray(rawReviewUpdated?.[0])
          ? rawReviewUpdated[0]
          : rawReviewUpdated;
        if (!reviewUpdated?.[0]) {
          throw new ConflictException(
            'La cita cambió de estado durante la validación; se revierte esta ejecución.',
          );
        }
        return {
          ...booking,
          status: 'pending_document_review',
          validationStatus: 'review_required',
          analyzedInvoicesCount: n8nResult.facturasCount,
          selectedOrdersCount: selectedOrders.length,
          confirmedOrders: [],
          releasedOrders: [],
          inconsistencies: reviewInconsistencies,
          releaseReasons: {},
          comparison,
          documents,
          receipts: [],
        };
      }

      await this.persistInvoiceIdentities(manager, supplierId, bookingId, invoices, 'validated');
      const validationPayload = {
        estadoGeneral: n8nResult.estadoGeneral,
        siguienteEtapa: n8nResult.siguienteEtapa,
        selectedLineIdsByOrder,
        comparison,
        confirmedOrders,
        releasedOrders,
        releaseReasons,
        documentedLinesByOrder,
      };

      const rawConfirmedUpdated = await manager.query(
        `UPDATE portal_appointment_bookings
         SET status = 'confirmed',
             order_numbers = $2::text[],
             released_order_numbers = $3::text[],
             validation_status = 'validated',
             validation_result = $4::jsonb,
             validation_error = NULL,
             confirmed_at = COALESCE(confirmed_at, NOW()),
             validated_at = NOW(),
             updated_at = NOW()
         WHERE id = $1::uuid
           AND status = 'pending_document_validation'
           AND validation_attempt_id = $5::uuid
         RETURNING id::text AS id`,
        [
          bookingId,
          confirmedOrders,
          releasedOrders,
          JSON.stringify(validationPayload),
          validationAttemptId,
        ],
      );
      const confirmedUpdated = Array.isArray(rawConfirmedUpdated?.[0])
        ? rawConfirmedUpdated[0]
        : rawConfirmedUpdated;
      if (!confirmedUpdated?.[0]) {
        throw new ConflictException(
          'La cita cambió de estado durante la validación; se revierte esta ejecución.',
        );
      }
      if (actor) {
        await this.recordActivity(manager, {
          bookingId,
          supplierId,
          orderNumbers: confirmedOrders,
          action: 'confirmed',
          actor,
          newDate: String(booking.date),
          newTime: String(booking.time).slice(0, 5),
          reason: null,
        });
      }

      const now = new Date().toISOString();
      const firstDocument = documents[0];
      const receipts: Array<Record<string, unknown>> = [];

      for (const [index, orderNumber] of confirmedOrders.entries()) {
        const countRows = (await manager.query(
          `SELECT COUNT(*)::int AS count
           FROM portal_appointment_receipts
           WHERE supplier_id = $1::uuid AND order_number = $2`,
          [supplierId, orderNumber],
        )) as Array<{ count: number }>;
        const receiptId = randomUUID();
        const receiptCode = `PRE-${orderNumber}-${String(Number(countRows[0]?.count || 0) + 1).padStart(3, '0')}`;
        const appointmentId = `apt-${bookingId}-${index}`;
        const receiptData = {
          id: receiptId,
          code: receiptCode,
          provider: supplierId,
          oc: orderNumber,
          date: '',
          scheduledDate: booking.date,
          scheduledTime: String(booking.time).slice(0, 5),
          notes,
          createdAt: now,
          createdBy: 'Proveedor',
          status: 'Factura recibida · cita confirmada',
          lines: [],
          qualityLines: [],
          selectedLineIds: selectedLineIdsByOrder[orderNumber] || [],
          appointmentId,
          remoteAppointmentId: bookingId,
          invoiceAttachment: firstDocument,
          invoiceAttachments: documents,
          invoiceType,
        };
        await manager.query(
          `INSERT INTO portal_appointment_receipts
             (id, booking_id, supplier_id, order_number, receipt_code, status, receipt_data)
           VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5, $6, $7::jsonb)
           ON CONFLICT (booking_id, order_number) DO NOTHING`,
          [
            receiptId,
            bookingId,
            supplierId,
            orderNumber,
            receiptCode,
            receiptData.status,
            JSON.stringify(receiptData),
          ],
        );
        receipts.push({ orderNumber, status: receiptData.status, data: receiptData });
      }

      return {
        ...booking,
        status: 'confirmed',
        order_numbers: confirmedOrders,
        released_order_numbers: releasedOrders,
        validationStatus: 'validated',
        analyzedInvoicesCount: n8nResult.facturasCount,
        selectedOrdersCount: selectedOrders.length,
        confirmedOrders,
        releasedOrders,
        inconsistencies: [],
        releaseReasons,
        comparison,
        documentedLinesByOrder,
        documents,
        receipts,
      };
    });
  }

  private buildLegacyInvoiceAnalyses(result: N8nConsolidatedResponse): InvoiceAnalysis[] {
    const grouped = new Map<string, InvoiceAnalysis>();
    for (const line of result.partidas || []) {
      const key = `${line.facturaUuid || ''}::${line.facturaFolio || ''}::${line.archivoOrigen || ''}`;
      let invoice = grouped.get(key);
      if (!invoice) {
        invoice = {
          uuid: line.facturaUuid || '',
          number: line.facturaFolio || '',
          supplierRfc: '',
          receiverRfc: '',
          orderNumbers: [],
          subtotal: null,
          total: null,
          lines: [],
        };
        grouped.set(key, invoice);
      }
      if (line.orderNumber && !invoice.orderNumbers.includes(line.orderNumber)) {
        invoice.orderNumbers.push(line.orderNumber);
      }
      invoice.lines.push({
        orderNumber: line.orderNumber || '',
        code: line.codigo || '',
        xmlCode: line.codigoXml || line.codigo || '',
        pdfCode: line.codigoPdf || '',
        description: line.descripcion || '',
        xmlDescription: line.descripcionXml || '',
        pdfDescription: line.descripcionPdf || '',
        quantity: line.cantidad,
        unit: line.unidad || '',
        unitPrice: line.valorUnitario ?? null,
        amount: line.importe ?? null,
        invoiceUuid: line.facturaUuid || '',
        invoiceNumber: line.facturaFolio || '',
        fileName: line.archivoOrigen || '',
      });
    }
    return [...grouped.values()];
  }

  private async findDuplicateInvoiceIdentities(
    manager: EntityManager,
    supplierId: string,
    bookingId: string,
    invoices: InvoiceAnalysis[],
  ): Promise<string[]> {
    const uuids = [...new Set(invoices.map((invoice) => invoice.uuid.trim().toUpperCase()).filter(Boolean))];
    const numbers = [...new Set(invoices
      .map((invoice) => invoice.number.trim().toUpperCase().replace(/\s+/g, ''))
      .filter(Boolean))];
    const lockKeys = [
      ...uuids.map((uuid) => `UUID:${uuid}`),
      ...numbers.map((number) => `NUMBER:${number}`),
    ].sort();
    if (!lockKeys.length) return [];

    await manager.query(
      `SELECT pg_advisory_xact_lock(hashtext($1), hashtext(identity_key))
       FROM unnest($2::text[]) AS identity_key`,
      [supplierId, lockKeys],
    );
    const rows = (await manager.query(
      `SELECT paii.invoice_uuid_normalized, paii.invoice_number_normalized
       FROM portal_appointment_invoice_identities paii
       JOIN portal_appointment_bookings b ON b.id = paii.booking_id
       WHERE paii.supplier_id = $1::uuid
         AND paii.booking_id <> $2::uuid
         AND paii.released_at IS NULL
         AND (
           paii.invoice_uuid_normalized = ANY($3::text[])
           OR paii.invoice_number_normalized = ANY($4::text[])
         )
         AND (
           b.status NOT IN ('cancelled', 'released', 'expired')
           OR EXISTS (
             SELECT 1
             FROM portal_appointment_receipts par
             WHERE par.booking_id = b.id
               AND COALESCE(par.status, '') NOT IN ('cancelled', 'void')
           )
           OR (
             paii.invoice_number_normalized IS NOT NULL
             AND EXISTS (
               SELECT 1
               FROM receipts r
               WHERE r.supplier_id = paii.supplier_id
                 AND UPPER(TRIM(COALESCE(r.supplier_invoice_number, ''))) = paii.invoice_number_normalized
                 AND COALESCE(r.status, '') NOT IN ('cancelled', 'void')
             )
           )
         )`,
      [supplierId, bookingId, uuids, numbers],
    )) as Array<{
      invoice_uuid_normalized: string | null;
      invoice_number_normalized: string | null;
    }>;
    return rows.flatMap((row) => [
      ...(row.invoice_uuid_normalized ? [`UUID:${row.invoice_uuid_normalized}`] : []),
      ...(row.invoice_number_normalized ? [`NUMBER:${row.invoice_number_normalized}`] : []),
    ]);
  }

  private async persistProposedEquivalences(
    manager: EntityManager,
    supplierId: string,
    proposals: Array<{
      supplierItemCode: string;
      ganonItemCode: string;
      supplierUnit: string | null;
      ganonUnit: string | null;
      unitConversionFactor: number | null;
    }>,
  ): Promise<void> {
    for (const proposal of proposals) {
      const supplierCode = this.normalizeCode(proposal.supplierItemCode);
      const ganonCode = this.normalizeCode(proposal.ganonItemCode);
      if (!supplierCode || !ganonCode || supplierCode === ganonCode) continue;

      const existing = (await manager.query(
        `SELECT id, status, unit_conversion_factor
         FROM supplier_item_code_equivalences
         WHERE supplier_id = $1::uuid
           AND supplier_item_code_normalized = $2
           AND ganon_item_code_normalized = $3
         LIMIT 1`,
        [supplierId, supplierCode, ganonCode],
      )) as Array<{ id: string; status: string; unit_conversion_factor: string | number | null }>;
      if (existing.length > 0) {
        if (
          existing[0].status === 'pending' &&
          existing[0].unit_conversion_factor === null &&
          proposal.unitConversionFactor !== null
        ) {
          await manager.query(
            `UPDATE supplier_item_code_equivalences
             SET supplier_unit = COALESCE(supplier_unit, $2),
                 ganon_unit = COALESCE(ganon_unit, $3),
                 unit_conversion_factor = $4
             WHERE id = $1::uuid
               AND status = 'pending'
               AND unit_conversion_factor IS NULL`,
            [
              existing[0].id,
              proposal.supplierUnit,
              proposal.ganonUnit,
              proposal.unitConversionFactor,
            ],
          );
        }
        continue;
      }

      await manager.query(
        `INSERT INTO supplier_item_code_equivalences
           (id, supplier_id, supplier_item_code, supplier_item_code_normalized,
            ganon_item_code, ganon_item_code_normalized, status, created_by,
            supplier_unit, ganon_unit, unit_conversion_factor)
         VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6, 'pending', 'system:auto_proposal', $7, $8, $9)
         ON CONFLICT DO NOTHING`,
        [
          randomUUID(),
          supplierId,
          proposal.supplierItemCode,
          supplierCode,
          proposal.ganonItemCode,
          ganonCode,
          proposal.supplierUnit,
          proposal.ganonUnit,
          proposal.unitConversionFactor,
        ],
      );
    }
  }

  private async persistInvoiceIdentities(
    manager: EntityManager,
    supplierId: string,
    bookingId: string,
    invoices: InvoiceAnalysis[],
    status: 'validated' | 'review_required',
  ): Promise<void> {
    for (const invoice of invoices) {
      const uuid = invoice.uuid.trim().toUpperCase() || null;
      const number = invoice.number.trim().toUpperCase().replace(/\s+/g, '') || null;
      if (!uuid && !number) continue;
      await manager.query(
        `UPDATE portal_appointment_invoice_identities paii
         SET released_at = NOW(),
             released_reason = 'reused_after_cancellation',
             updated_at = NOW()
         FROM portal_appointment_bookings b
         WHERE b.id = paii.booking_id
           AND paii.supplier_id = $1::uuid
           AND paii.booking_id <> $2::uuid
           AND paii.released_at IS NULL
           AND (
             ($3::text IS NOT NULL AND paii.invoice_uuid_normalized = $3)
             OR ($4::text IS NOT NULL AND paii.invoice_number_normalized = $4)
           )
           AND b.status IN ('cancelled', 'released', 'expired')
           AND NOT EXISTS (
             SELECT 1
             FROM portal_appointment_receipts par
             WHERE par.booking_id = b.id
               AND COALESCE(par.status, '') NOT IN ('cancelled', 'void')
           )
           AND NOT (
             paii.invoice_number_normalized IS NOT NULL
             AND EXISTS (
               SELECT 1
               FROM receipts r
               WHERE r.supplier_id = paii.supplier_id
                 AND UPPER(TRIM(COALESCE(r.supplier_invoice_number, ''))) = paii.invoice_number_normalized
                 AND COALESCE(r.status, '') NOT IN ('cancelled', 'void')
             )
           )`,
        [supplierId, bookingId, uuid, number],
      );
      let rows = (await manager.query(
        `INSERT INTO portal_appointment_invoice_identities
           (id, supplier_id, booking_id, invoice_uuid_normalized,
            invoice_number_normalized, status)
         VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5, $6)
         ON CONFLICT DO NOTHING
         RETURNING id`,
        [randomUUID(), supplierId, bookingId, uuid, number, status],
      )) as Array<{ id: string }>;
      if (!rows[0]) {
        rows = (await manager.query(
          `UPDATE portal_appointment_invoice_identities
           SET invoice_uuid_normalized = COALESCE($3, invoice_uuid_normalized),
               invoice_number_normalized = COALESCE($4, invoice_number_normalized),
               status = $5,
               updated_at = NOW()
           WHERE supplier_id = $1::uuid
             AND booking_id = $2::uuid
             AND (
               ($3::text IS NOT NULL AND invoice_uuid_normalized = $3)
               OR ($4::text IS NOT NULL AND invoice_number_normalized = $4)
             )
           RETURNING id`,
          [supplierId, bookingId, uuid, number, status],
        )) as Array<{ id: string }>;
      }
      if (!rows[0]) {
        throw new ConflictException(
          `La factura ${invoice.number || invoice.uuid} fue registrada en otra cita durante la validación. Vuelve a intentarlo para actualizar el estado.`,
        );
      }
    }
  }

  async acceptEquivalenceAndRevalidate(
    user: PortalAuthUser,
    id: string,
    value: unknown,
  ): Promise<Record<string, unknown>> {
    this.requireUuid(id, 'La cita');
    const role = String(user.role || '').toLowerCase();
    const isAdminOrBuyer = role === 'admin';
    const allowProviderDev =
      role === 'provider' &&
      process.env.ALLOW_PROVIDER_EQUIVALENCE_APPROVAL === 'true' &&
      process.env.NODE_ENV === 'development';
    if (!isAdminOrBuyer && !allowProviderDev) {
      throw new ForbiddenException('No tienes permisos para aprobar equivalencias de artículos.');
    }

    const body = isRecord(value) ? value : {};
    const supplierItemCode = String(body.supplierItemCode ?? '').trim();
    const ganonItemCode = String(body.ganonItemCode ?? '').trim();
    if (!supplierItemCode || !ganonItemCode) {
      throw new BadRequestException('Debes indicar el código del proveedor y el código GANON.');
    }
    const supplierCodeNorm = this.normalizeCode(supplierItemCode);
    const ganonCodeNorm = this.normalizeCode(ganonItemCode);
    if (!supplierCodeNorm || !ganonCodeNorm || supplierCodeNorm === ganonCodeNorm) {
      throw new BadRequestException('Los códigos de equivalencia no son válidos.');
    }

    const actor = user.subject || user.id || role;
    const rows = (await this.dataSource.query(
      `SELECT id::text AS id, supplier_id::text AS supplier_id, status, validation_result, order_numbers
       FROM portal_appointment_bookings
       WHERE id = $1::uuid`,
      [id],
    )) as Array<{ id: string; supplier_id: string; status: string; validation_result: unknown; order_numbers: string[] }>;
    const booking = rows[0];
    if (!booking) throw new NotFoundException('No se encontró la cita.');
    if (role === 'provider' && user.supplierId !== booking.supplier_id) {
      throw new ForbiddenException('No puedes modificar citas de otro proveedor.');
    }
    if (booking.status !== 'pending_document_review') {
      throw new ConflictException('Solo se pueden aceptar equivalencias en citas pendientes de revisión documental.');
    }

    const validationResult = isRecord(booking.validation_result)
      ? booking.validation_result
      : {};

    const comparison = isRecord(validationResult.comparison)
      ? validationResult.comparison
      : {};

    if (
      validationResult.estadoGeneral !== 'DOCUMENTAL_VALIDADO' ||
      comparison.documentValidationStatus !== 'validated'
    ) {
      throw new BadRequestException(
        'Los documentos no cuentan con una validacion satisfactoria.',
      );
    }

    const invoices = Array.isArray(comparison.invoices)
      ? comparison.invoices
      : [];

    const authorizedOrders = Array.isArray(booking.order_numbers)
      ? booking.order_numbers
      : [];

    const eligibleCandidate = invoices.some((invoice: unknown) => {
      if (!isRecord(invoice)) return false;

      const unmatchedLines = Array.isArray(invoice.unmatchedLines)
        ? invoice.unmatchedLines
        : [];

      return unmatchedLines.some((line: unknown) => {
        if (!isRecord(line) || !isRecord(line.invoiceLine)) {
          return false;
        }

        const invoiceLine = line.invoiceLine;

        const codes = [
          invoiceLine.xmlCode,
          invoiceLine.code,
          invoiceLine.pdfCode,
        ].map((code) => this.normalizeCode(code));

        if (!codes.includes(supplierCodeNorm)) {
          return false;
        }

        const candidates = Array.isArray(line.diagnosticCandidates)
          ? line.diagnosticCandidates.filter(isRecord)
          : [];

        const best = candidates[0];

        if (!best || !best.lineId) return false;

        if (
          !Number.isFinite(Number(best.score)) ||
          Number(best.score) <= 0
        ) {
          return false;
        }

        if (
          !candidates.slice(1).every(
            (candidate) =>
              Number.isFinite(Number(candidate.score)) &&
              Number(candidate.score) < 0,
          )
        ) {
          return false;
        }

        if (this.normalizeCode(best.itemCode) !== ganonCodeNorm) {
          return false;
        }

        const orderNumber = this.normalizeCode(best.orderNumber);

        return authorizedOrders.some(
          (order) => this.normalizeCode(order) === orderNumber,
        );
      });
    });

    if (!eligibleCandidate) {
      throw new BadRequestException(
        'La equivalencia no corresponde a un candidato elegible de esta cita.',
      );
    }

    if (
      body.unitConversionFactor != null ||
      body.supplierUnit != null ||
      body.ganonUnit != null
    ) {
      throw new BadRequestException(
        'No se permite modificar conversiones de unidades desde esta solicitud.',
      );
    }

    await this.dataSource.transaction(async (manager) => {
      await manager.query(
        `SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))`,
        [
          booking.supplier_id,
          `equivalence:${supplierCodeNorm}`,
        ],
      );

      const lockedBookings = (await manager.query(
        `SELECT id::text AS id
         FROM portal_appointment_bookings
         WHERE id = $1::uuid
           AND supplier_id = $2::uuid
           AND status = 'pending_document_review'
           AND validation_result::jsonb = $3::jsonb
           AND order_numbers = $4::text[]
         FOR UPDATE`,
        [
          id,
          booking.supplier_id,
          JSON.stringify(booking.validation_result),
          booking.order_numbers,
        ],
      )) as Array<{ id: string }>;

      if (!lockedBookings[0]) {
        throw new ConflictException(
          'La cita o su diagnostico cambio. Actualiza el portal antes de continuar.',
        );
      }

      const conflicts = (await manager.query(
        `SELECT id
         FROM supplier_item_code_equivalences
         WHERE supplier_id = $1::uuid
           AND supplier_item_code_normalized = $2
           AND ganon_item_code_normalized <> $3
           AND status = 'approved'
         LIMIT 1`,
        [booking.supplier_id, supplierCodeNorm, ganonCodeNorm],
      )) as Array<{ id: string }>;
      if (conflicts.length > 0) {
        throw new ConflictException('Ya existe una equivalencia aprobada contradictoria para este proveedor y código.');
      }

      const existing = (await manager.query(
        `SELECT id::text AS id, status
         FROM supplier_item_code_equivalences
         WHERE supplier_id = $1::uuid
           AND supplier_item_code_normalized = $2
           AND ganon_item_code_normalized = $3
         LIMIT 1`,
        [booking.supplier_id, supplierCodeNorm, ganonCodeNorm],
      )) as Array<{ id: string; status: string }>;

      if (existing[0]) {
        await manager.query(
          `UPDATE supplier_item_code_equivalences
           SET status = 'approved',
               approved_by = $2,
               approved_at = NOW(),
               supplier_unit = COALESCE(supplier_unit, $3),
               ganon_unit = COALESCE(ganon_unit, $4),
               unit_conversion_factor = COALESCE(unit_conversion_factor, $5)
           WHERE id = $1::uuid`,
          [
            existing[0].id,
            actor,
            body.supplierUnit ? String(body.supplierUnit) : null,
            body.ganonUnit ? String(body.ganonUnit) : null,
            body.unitConversionFactor !== undefined && body.unitConversionFactor !== null
              ? Number(body.unitConversionFactor)
              : null,
          ],
        );
      } else {
        await manager.query(
          `INSERT INTO supplier_item_code_equivalences
             (id, supplier_id, supplier_item_code, supplier_item_code_normalized,
              ganon_item_code, ganon_item_code_normalized, status, created_by, approved_by, approved_at,
              supplier_unit, ganon_unit, unit_conversion_factor)
           VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6, 'approved', $7, $7, NOW(), $8, $9, $10)`,
          [
            randomUUID(),
            booking.supplier_id,
            supplierItemCode,
            supplierCodeNorm,
            ganonItemCode,
            ganonCodeNorm,
            actor,
            body.supplierUnit ? String(body.supplierUnit) : null,
            body.ganonUnit ? String(body.ganonUnit) : null,
            body.unitConversionFactor !== undefined && body.unitConversionFactor !== null
              ? Number(body.unitConversionFactor)
              : null,
          ],
        );
      }
    });

    return this.retryValidation(user, id, true);
  }

  async saveReceipt(
    user: PortalAuthUser,
    id: string,
    orderNumber: string,
    value: unknown,
  ): Promise<Record<string, unknown>> {
    this.requireUuid(id, 'La cita');
    if (!['provider', 'cedis', 'cali', 'admin'].includes(user.role)) {
      throw new ForbiddenException('No tienes permiso para guardar este prerecibo.');
    }
    const rows = (await this.dataSource.query(
      `SELECT supplier_id::text AS supplier_id, order_numbers, validation_result, status
       FROM portal_appointment_bookings
       WHERE id = $1::uuid`,
      [id],
    )) as Array<{
      supplier_id: string;
      order_numbers: string[];
      validation_result: unknown;
      status: string;
    }>;
    const booking = rows[0];
    if (!booking) throw new NotFoundException('No se encontró la cita asociada al prerecibo.');
    if (user.role === 'provider' && user.supplierId !== booking.supplier_id) {
      throw new ForbiddenException('Solo puedes guardar prerecibos de tu proveedor.');
    }
    if (booking.status !== 'confirmed' && booking.status !== 'cancelled') {
      throw new ConflictException('La cita todavía no está confirmada.');
    }
    if (!booking.order_numbers.includes(orderNumber)) {
      throw new BadRequestException('La orden no pertenece a esta cita.');
    }
    if (!isRecord(value) || value.oc !== orderNumber) {
      throw new BadRequestException('Los datos del prerecibo no corresponden a la orden.');
    }
    const validationResult = isRecord(booking.validation_result)
      ? booking.validation_result
      : {};
    const selectedLineIdsByOrder = isRecord(validationResult.selectedLineIdsByOrder)
      ? validationResult.selectedLineIdsByOrder
      : {};
    const selectedLineIds = selectedLineIdsByOrder[orderNumber];
    if (Array.isArray(selectedLineIds) && selectedLineIds.length) {
      for (const field of ['lines', 'qualityLines']) {
        const receiptLines = value[field];
        if (
          Array.isArray(receiptLines) &&
          receiptLines.some((line) =>
            !isRecord(line) ||
            typeof line.lineId !== 'string' ||
            !selectedLineIds.includes(line.lineId),
          )
        ) {
          throw new BadRequestException(
            'El prerecibo incluye partidas que no fueron seleccionadas para esta cita.',
          );
        }
      }
    }
    const status = typeof value.status === 'string' ? value.status : '';
    const receiptCode = typeof value.code === 'string' ? value.code : '';
    if (!status || !receiptCode || receiptCode.length > 255) {
      throw new BadRequestException('El folio y estado del prerecibo son obligatorios.');
    }
    if (user.role === 'provider' && status !== 'Factura recibida · cita confirmada') {
      throw new ForbiddenException('El proveedor no puede modificar el estado de recepción.');
    }
    const serialized = JSON.stringify(value);
    if (serialized.length > 1_000_000) {
      throw new BadRequestException('El registro del prerecibo excede el tamaño permitido.');
    }
    const saved = (await this.dataSource.query(
      `INSERT INTO portal_appointment_receipts
         (id, booking_id, supplier_id, order_number, receipt_code, status, receipt_data)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5, $6, $7::jsonb)
       ON CONFLICT (booking_id, order_number)
       DO UPDATE SET receipt_code = EXCLUDED.receipt_code,
                     status = EXCLUDED.status,
                     receipt_data = EXCLUDED.receipt_data,
                     updated_at = NOW()
       WHERE portal_appointment_receipts.supplier_id = EXCLUDED.supplier_id
       RETURNING order_number, status, receipt_data`,
      [
        randomUUID(),
        id,
        booking.supplier_id,
        orderNumber,
        receiptCode,
        status,
        serialized,
      ],
    )) as Array<Record<string, unknown>>;
    if (!saved[0]) {
      throw new ConflictException('No se pudo actualizar el prerecibo de esta cita.');
    }
    return {
      orderNumber: saved[0].order_number,
      status: saved[0].status,
      data: saved[0].receipt_data,
    };
  }

  async getDocument(
    user: PortalAuthUser,
    bookingId: string,
    documentId: string,
  ): Promise<{ stream: Readable; fileName: string; mimeType: string }> {
    this.requireUuid(bookingId, 'La cita');
    this.requireUuid(documentId, 'El documento');
    if (!['provider', 'cedis', 'buyer', 'admin'].includes(user.role)) {
      throw new ForbiddenException('No tienes permiso para descargar documentos de citas.');
    }
    const rows = (await this.dataSource.query(
      `SELECT d.file_path, d.file_name, d.mime_type, b.supplier_id::text AS supplier_id
       FROM portal_appointment_documents d
       JOIN portal_appointment_bookings b ON b.id = d.booking_id
       WHERE d.booking_id = $1::uuid AND d.id = $2::uuid`,
      [bookingId, documentId],
    )) as Array<{ file_path: string; file_name: string; mime_type: string; supplier_id: string }>;
    const document = rows[0];
    if (!document) throw new NotFoundException('No se encontró el documento solicitado.');
    if (user.role === 'provider' && user.supplierId !== document.supplier_id) {
      throw new ForbiddenException('Solo puedes descargar documentos de tu proveedor.');
    }
    const fullPath = this.resolveStoredFilePath(document.file_path);
    try {
      await access(fullPath);
    } catch {
      throw new InternalServerErrorException(
        'El archivo no está disponible en el almacenamiento persistente.',
      );
    }
    return {
      stream: createReadStream(fullPath),
      fileName: document.file_name,
      mimeType: document.mime_type,
    };
  }

  async release(user: PortalAuthUser, id: string): Promise<{ released: boolean }> {
    const supplierId = this.requireProvider(user);
    const rows = (await this.dataSource.query(
      `UPDATE portal_appointment_bookings
       SET status = CASE WHEN expires_at <= NOW() THEN 'expired' ELSE 'released' END,
           updated_at = NOW()
       WHERE id = $1::uuid AND supplier_id = $2::uuid AND status = 'reserved'
       RETURNING id`,
      [id, supplierId],
    )) as Array<{ id: string }>;
    return { released: rows.length > 0 };
  }

  async reschedule(
    user: PortalAuthUser,
    id: string,
    value: unknown,
  ): Promise<{ rescheduled: boolean; date: string; time: string }> {
    const supplierId = this.requireProvider(user);
    this.requireUuid(id, 'La cita');
    const input = parseReservation({
      ...(isRecord(value) ? value : {}),
      orderNumbers: ['appointment-reschedule'],
    });
    const reason = isRecord(value) && typeof value.reason === 'string'
      ? value.reason.trim().slice(0, 500)
      : '';
    try {
      const result = await this.dataSource.transaction(async (manager) => {
        const rows = await manager.query(
          `SELECT id::text AS id, supplier_id::text AS supplier_id,
                  order_numbers, appointment_date::text AS previous_date,
                  appointment_time::text AS previous_time, status
           FROM portal_appointment_bookings
           WHERE id = $1::uuid
           FOR UPDATE`,
          [id],
        ) as Array<Record<string, unknown> & { order_numbers: string[] }>;
        const booking = rows[0];
        if (!booking || booking.supplier_id !== supplierId) {
          throw new NotFoundException('No se encontró la cita de tu proveedor.');
        }
        if (booking.status !== 'confirmed') {
          throw new BadRequestException('Solo puedes reprogramar citas confirmadas.');
        }
        const future = await manager.query(
          `SELECT ($1::date + $2::time) >
                  (NOW() AT TIME ZONE 'America/Mexico_City') AS is_future`,
          [input.date, input.time],
        ) as Array<{ is_future: boolean }>;
        if (!future[0]?.is_future) {
          throw new BadRequestException('La nueva fecha y hora debe ser futura.');
        }
        await manager.query(
          `SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))`,
          [input.date, input.time],
        );
        const conflicts = await manager.query(
          `SELECT id
           FROM portal_appointment_bookings
           WHERE id <> $1::uuid
             AND appointment_date = $2::date
             AND appointment_time = $3::time
             AND (
               status IN (
                 'pending_document_validation',
                 'pending_document_review',
                 'validation_error',
                 'confirmed'
               ) OR (status = 'reserved' AND expires_at > NOW())
             )
           LIMIT 1`,
          [id, input.date, input.time],
        ) as Array<{ id: string }>;
        if (conflicts.length) {
          await this.recordActivity(manager, {
            bookingId: id,
            supplierId,
            orderNumbers: booking.order_numbers,
            action: 'reschedule_rejected',
            actor: user,
            previousDate: String(booking.previous_date),
            previousTime: String(booking.previous_time).slice(0, 5),
            newDate: input.date,
            newTime: input.time,
            reason: reason || null,
          });
          return { rescheduled: false as const, date: input.date, time: input.time };
        }
        await manager.query(
          `UPDATE portal_appointment_bookings
           SET appointment_date = $2::date,
               appointment_time = $3::time,
               updated_at = NOW()
           WHERE id = $1::uuid`,
          [id, input.date, input.time],
        );
        await manager.query(
          `UPDATE portal_appointment_receipts
           SET receipt_data = jsonb_set(
                 jsonb_set(receipt_data, '{scheduledDate}', to_jsonb($2::text), true),
                 '{scheduledTime}', to_jsonb($3::text), true
               ),
               updated_at = NOW()
           WHERE booking_id = $1::uuid`,
          [id, input.date, input.time],
        );
        await this.recordActivity(manager, {
          bookingId: id,
          supplierId,
          orderNumbers: booking.order_numbers,
          action: 'rescheduled',
          actor: user,
          previousDate: String(booking.previous_date),
          previousTime: String(booking.previous_time).slice(0, 5),
          newDate: input.date,
          newTime: input.time,
          reason: reason || null,
        });
        return { rescheduled: true as const, date: input.date, time: input.time };
      });
      if (!result.rescheduled) {
        throw new ConflictException('Ese horario ya está ocupado. La solicitud quedó registrada; selecciona otro disponible.');
      }
      return result;
    } catch (error) {
      if (
        typeof error === 'object' &&
        error !== null &&
        'code' in error &&
        error.code === '23505'
      ) {
        throw new ConflictException('Ese horario acaba de ocuparse. Selecciona otro disponible.');
      }
      throw error;
    }
  }

  async cancel(user: PortalAuthUser, id: string): Promise<{ cancelled: boolean }> {
    if (user.role !== 'provider' && user.role !== 'cedis' && user.role !== 'admin') {
      throw new ForbiddenException('No tienes permiso para cancelar citas.');
    }
    if (user.role === 'provider' && !user.supplierId) {
      throw new ForbiddenException('Tu usuario no tiene un proveedor asignado.');
    }
    this.requireUuid(id, 'La cita');
    await this.dataSource.transaction(async (manager) => {
      const current = await manager.query(
        `SELECT id::text AS id, supplier_id::text AS supplier_id,
                order_numbers, appointment_date::text AS previous_date,
                appointment_time::text AS previous_time, status
         FROM portal_appointment_bookings
         WHERE id = $1::uuid
           AND ($2::uuid IS NULL OR supplier_id = $2::uuid)
         FOR UPDATE`,
        [id, user.role === 'provider' ? user.supplierId : null],
      ) as Array<Record<string, unknown> & { order_numbers: string[] }>;
      if (!current[0]) {
        throw new NotFoundException('La cita no existe o no pertenece a tu proveedor.');
      }
      const booking = current[0];
      const cancelled = (await manager.query(
        `UPDATE portal_appointment_bookings
         SET status = 'cancelled', cancelled_at = NOW(), updated_at = NOW()
         WHERE id = $1::uuid
          AND status IN ('reserved', 'confirmed', 'pending_document_validation', 'pending_document_review', 'validation_error')
           AND (
             status IN ('reserved', 'pending_document_validation', 'pending_document_review', 'validation_error')
             OR (appointment_date + appointment_time) >
                (NOW() AT TIME ZONE 'America/Mexico_City')
           )
           AND ($2::uuid IS NULL OR supplier_id = $2::uuid)
         RETURNING id`,
        [id, user.role === 'provider' ? user.supplierId : null],
      )) as Array<{ id: string }>;
      if (!cancelled[0]) {
        throw new NotFoundException('La cita ya fue cancelada o su horario ya pasó.');
      }
      await manager.query(
        `UPDATE portal_appointment_receipts
         SET status = 'Cita cancelada · disponible para reprogramar',
             receipt_data = jsonb_set(
               receipt_data, '{status}',
               to_jsonb('Cita cancelada · disponible para reprogramar'::text), true
             ),
             updated_at = NOW()
         WHERE booking_id = $1::uuid`,
        [id],
      );
      await this.recordActivity(manager, {
        bookingId: id,
        supplierId: String(booking.supplier_id),
        orderNumbers: booking.order_numbers,
        action: 'cancelled',
        actor: user,
        previousDate: String(booking.previous_date),
        previousTime: String(booking.previous_time).slice(0, 5),
        newDate: null,
        newTime: null,
        reason: null,
      });
      return true;
    });
    return { cancelled: true };
  }

  private async recordActivity(
    executor: { query: DataSource['query'] },
    activity: {
      bookingId: string;
      supplierId: string;
      orderNumbers: string[];
      action: 'confirmed' | 'rescheduled' | 'reschedule_rejected' | 'cancelled';
      actor: PortalAuthUser;
      previousDate?: string;
      previousTime?: string;
      newDate?: string | null;
      newTime?: string | null;
      reason: string | null;
    },
  ): Promise<void> {
    const activityId = randomUUID();
    await executor.query(
      `INSERT INTO portal_appointment_activity
         (id, booking_id, supplier_id, action, actor_role, actor_name,
          previous_date, previous_time, new_date, new_time, reason)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5, $6,
               $7::date, $8::time, $9::date, $10::time, $11)`,
      [
        activityId,
        activity.bookingId,
        activity.supplierId,
        activity.action,
        activity.actor.role,
        activity.actor.name,
        activity.previousDate || null,
        activity.previousTime || null,
        activity.newDate || null,
        activity.newTime || null,
        activity.reason,
      ],
    );
    if (activity.actor.role !== 'provider' || activity.action === 'confirmed') return;
    const suppliers = await executor.query(
      `SELECT name FROM suppliers WHERE id = $1::uuid`,
      [activity.supplierId],
    ) as Array<{ name: string }>;
    const supplierName = suppliers[0]?.name || 'El proveedor';
    const orders = activity.orderNumbers.join(', ');
    const title = activity.action === 'rescheduled'
      ? 'Cita reprogramada por el proveedor'
      : activity.action === 'reschedule_rejected'
        ? 'Solicitud de cambio de cita no disponible'
        : 'Cita cancelada por el proveedor';
    const message = activity.action === 'rescheduled'
      ? `${supplierName} reprogramó la cita de ${orders} del ${activity.previousDate} ${activity.previousTime} al ${activity.newDate} ${activity.newTime}.${activity.reason ? ` Motivo: ${activity.reason}` : ''}`
      : activity.action === 'reschedule_rejected'
        ? `${supplierName} solicitó cambiar la cita de ${orders} del ${activity.previousDate} ${activity.previousTime} al ${activity.newDate} ${activity.newTime}, pero el horario ya estaba ocupado.${activity.reason ? ` Motivo: ${activity.reason}` : ''}`
        : `${supplierName} canceló la cita de ${orders} del ${activity.previousDate} ${activity.previousTime}.`;
    for (const recipientRole of ['buyer', 'admin', 'cedis']) {
      await executor.query(
        `INSERT INTO portal_appointment_notifications
           (id, activity_id, recipient_role, title, message)
         VALUES ($1::uuid, $2::uuid, $3, $4, $5)`,
        [randomUUID(), activityId, recipientRole, title, message],
      );
    }
  }

  async getPurchaseOrderComparisonContext(
    executor: { query: DataSource['query'] },
    params: {
      supplierId: string;
      orderNumbers: string[];
      excludeBookingId?: string;
    },
  ) {
    const normalizedOrders = Array.from(
      new Set(params.orderNumbers.map((oc) => this.normalizeCode(oc)).filter(Boolean)),
    );
    const compactOrders = Array.from(new Set(normalizedOrders.flatMap((order) => {
      const canonical = normalizePurchaseOrderNumber(order);
      return canonical ? [canonical, `OC${canonical}`] : [];
    })));

    const poRows = (await executor.query(
      `SELECT po.po_number AS order_number,
              po.supplier_id::text AS po_supplier_id,
              pol.id::text AS line_id,
              pol.line_number,
              pol.item_name,
              COALESCE(pol.description, '') AS description,
              COALESCE(pol.unit, '') AS unit,
              COALESCE(pol.unit_price, 0)::numeric AS unit_price,
              COALESCE(pol.amount, 0)::numeric AS amount,
              COALESCE(pol.is_closed, false) AS is_closed,
              pol.netsuite_quantity_pending::numeric AS netsuite_quantity_pending,
              po.status AS po_status,
              COALESCE(pol.quantity_ordered, 0)::numeric AS quantity_ordered,
              GREATEST(
                COALESCE(pol.quantity_received, 0),
                COALESCE(
                  SUM(rl.quantity_delivered) FILTER (
                    WHERE r.receipt_type = 'final' AND r.status IN ('released', 'completed')
                  ), 0
                )
              )::numeric AS physical_delivered
       FROM purchase_orders po
       JOIN purchase_order_lines pol ON pol.purchase_order_id = po.id
       LEFT JOIN receipts r ON r.purchase_order_id = po.id
       LEFT JOIN receipt_lines rl ON rl.receipt_id = r.id AND rl.purchase_order_line_id = pol.id
       WHERE UPPER(TRIM(po.po_number)) = ANY($1::text[])
          OR REGEXP_REPLACE(UPPER(po.po_number), '[^A-Z0-9]', '', 'g') = ANY($2::text[])
       GROUP BY po.id, pol.id
       ORDER BY pol.line_number ASC, pol.id ASC`,
      [normalizedOrders, compactOrders],
    )) as Array<{
      order_number: string;
      po_supplier_id: string;
      line_id: string;
      line_number: number | string | null;
      item_name: string;
      description: string;
      unit: string;
      unit_price: string;
      amount: string;
      quantity_ordered: string;
      is_closed?: boolean;
      netsuite_quantity_pending?: string | null;
      po_status?: string | null;
      physical_delivered: string;
    }>;

      const compactItemKey = (value: unknown) =>
        String(value || '').trim().toUpperCase().replace(/\s+/g, '');
      const missingDescCodes = Array.from(
        new Set(
          poRows
            .filter((r) => !String(r.description || '').trim() && String(r.item_name || '').trim())
            .map((r) => compactItemKey(r.item_name)),
        ),
      );
      if (missingDescCodes.length) {
        const descRows = (await executor.query(
          `SELECT UPPER(REGEXP_REPLACE(TRIM(item_name), '\\s+', '', 'g')) AS code_key,
                  COUNT(DISTINCT NULLIF(TRIM(description), ''))::int AS distinct_count,
                  MIN(NULLIF(TRIM(description), '')) AS sample_description
           FROM purchase_order_lines
           WHERE NULLIF(TRIM(description), '') IS NOT NULL
             AND UPPER(REGEXP_REPLACE(TRIM(item_name), '\\s+', '', 'g')) = ANY($1::text[])
           GROUP BY 1`,
          [missingDescCodes],
        )) as Array<{ code_key: string; distinct_count: number; sample_description: string | null }>;
        const descByCode = new Map<string, string>();
        for (const d of descRows) {
          if (Number(d.distinct_count) === 1 && d.sample_description) {
            descByCode.set(d.code_key, d.sample_description);
          }
        }
        let enrichedCount = 0;
        for (const row of poRows) {
          if (!String(row.description || '').trim()) {
            const enriched = descByCode.get(compactItemKey(row.item_name));
            if (enriched) {
              row.description = enriched;
              enrichedCount += 1;
            }
          }
        }
        console.info(
          `Enriquecimiento de contexto OC: faltantes=${missingDescCodes.length}, enriquecidas=${enrichedCount}`,
        );
      }

    const otherConfirmedRows = (await executor.query(
      `SELECT validation_result->'documentedLinesByOrder' AS documented_lines
       FROM portal_appointment_bookings
       WHERE supplier_id = $1::uuid
         AND ($2::uuid IS NULL OR id <> $2::uuid)
         AND status = 'confirmed'
         AND validation_result IS NOT NULL`,
      [params.supplierId, params.excludeBookingId ?? null],
    )) as Array<{
      documented_lines: Record<string, Array<{ lineId: string; documentedQty: number }>> | null;
    }>;

    const otherCommittedByLine = new Map<string, number>();
    for (const row of otherConfirmedRows) {
      const docLines = row.documented_lines;
      if (!docLines || typeof docLines !== 'object') continue;
      for (const lines of Object.values(docLines)) {
        if (!Array.isArray(lines)) continue;
        for (const l of lines) {
          const prev = otherCommittedByLine.get(l.lineId) || 0;
          otherCommittedByLine.set(l.lineId, prev + Number(l.documentedQty || 0));
        }
      }
    }

    const linesByOc = new Map<string, typeof poRows>();
    const unauthorizedOrdersSet = new Set<string>();
    const ambiguousOrderNumbers = new Set<string>();
    const storedOrderNumbersByKey = new Map<string, Set<string>>();
    for (const row of poRows) {
      const ocKey = normalizePurchaseOrderNumber(row.order_number);
      const storedNumbers = storedOrderNumbersByKey.get(ocKey) || new Set<string>();
      storedNumbers.add(String(row.order_number));
      storedOrderNumbersByKey.set(ocKey, storedNumbers);
      if (String(row.po_supplier_id) !== String(params.supplierId)) {
        unauthorizedOrdersSet.add(ocKey);
        continue;
      }
      const arr = linesByOc.get(ocKey) || [];
      arr.push(row);
      linesByOc.set(ocKey, arr);
    }
    for (const [key, numbers] of storedOrderNumbersByKey) {
      if (numbers.size > 1) ambiguousOrderNumbers.add(key);
    }

    for (const [lineId, committed] of otherCommittedByLine) {
      const line = poRows.find((row) => row.line_id === lineId);
      if (!line) continue;
      otherCommittedByLine.set(
        lineId,
        Math.max(0, committed - Number(line.physical_delivered || 0)),
      );
    }

    return {
      poRows,
      otherCommittedByLine,
      linesByOc,
      unauthorizedOrdersSet,
      ambiguousOrderNumbers,
    };
  }

  private validateAppointmentFiles(files: AppointmentUpload[]): AppointmentUpload[] {
    if (!Array.isArray(files) || files.length < 1 || files.length > 10) {
      throw new BadRequestException('Adjunta de 1 a 10 archivos PDF/XML.');
    }
    let pdfCount = 0;
    let xmlCount = 0;
    for (const file of files) {
      if (!file || !Buffer.isBuffer(file.buffer)) {
        throw new BadRequestException('Uno de los archivos adjuntos no es válido.');
      }
      if (file.size < 1) {
        throw new BadRequestException('El archivo adjunto está vacío.');
      }
      const extension = extname(file.originalname).toLowerCase();
      const mimeType = String(file.mimetype || '').toLowerCase();
      if (extension === '.pdf') {
        pdfCount += 1;
        if (
          !['application/pdf', 'application/octet-stream'].includes(mimeType) ||
          file.buffer.subarray(0, 5).toString('ascii') !== '%PDF-'
        ) {
          throw new BadRequestException(`El archivo ${file.originalname} no es un PDF válido.`);
        }
      } else if (extension === '.xml') {
        xmlCount += 1;
        const content = file.buffer
          .subarray(0, Math.min(file.buffer.length, 4096))
          .toString('utf8')
          .replace(/^\uFEFF/, '')
          .trimStart();
        if (!content.startsWith('<')) {
          throw new BadRequestException(`El archivo ${file.originalname} no es un XML válido.`);
        }
      } else {
        throw new BadRequestException('Solo se aceptan archivos PDF y XML.');
      }
    }
    return files;
  }

  private safeOriginalFileName(fileName: string): string {
    const cleaned = fileName
      .replace(/[\\/]/g, '')
      .replace(/[\u0000-\u001f\u007f]/g, '')
      .trim()
      .slice(0, 255);
    return cleaned || 'documento';
  }

  private resolveStoredFilePath(relativePath: string): string {
    const fullPath = resolve(this.filesRoot, relativePath);
    const rootPrefix = this.filesRoot.endsWith(sep)
      ? this.filesRoot
      : `${this.filesRoot}${sep}`;
    if (!fullPath.startsWith(rootPrefix)) {
      throw new InternalServerErrorException('La ruta del archivo no es válida.');
    }
    return fullPath;
  }

  private requireUuid(value: string, label: string): void {
    if (
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
        value,
      )
    ) {
      throw new BadRequestException(`${label} no tiene un identificador válido.`);
    }
  }

  private requireProvider(user: PortalAuthUser): string {
    if (user.role !== 'provider' || !user.supplierId) {
      throw new ForbiddenException('Solo el proveedor asignado puede reservar este horario.');
    }
    return user.supplierId;
  }

  private parseDate(value: unknown): string {
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
      throw new BadRequestException('La fecha no es válida.');
    }
    const parsed = new Date(`${value}T12:00:00Z`);
    if (
      Number.isNaN(parsed.getTime()) ||
      parsed.toISOString().slice(0, 10) !== value
    ) {
      throw new BadRequestException('La fecha no es válida.');
    }
    return value;
  }
}
