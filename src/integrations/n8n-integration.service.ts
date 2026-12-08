
import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource, EntityManager } from 'typeorm';
import { AppointmentsService } from '../appointments/appointments.service';
import { normalizePurchaseOrderNumber as normalizeReservedPurchaseOrderNumber } from '../appointments/invoice-order-matcher';

type RecordData = Record<string, unknown>;

interface PurchaseOrderLineInput {
  lineId: string;
  lineNumber: number | null;
  itemId: string | null;
  sku: string | null;
  description: string | null;
  quantity: string | null;
  quantityReceived: string | null;
  unitPrice: string;
  amount: string;
  units: string | null;
}

interface PurchaseOrderInput {
  netsuiteId: string;
  orderNumber: string;
  vendorId: string;
  supplierId: string;
  orderDate: string | null;
  deliveryDate: string | null;
  status: string;
  total: string;
  currency: string;
  lines: PurchaseOrderLineInput[];
}

interface PurchaseOrderStatusLineUpdateInput {
  lineId: string | null;
  lineNumber: number | null;
  itemId: string | null;
  itemName: string | null;
  description: string | null;
  unit: string | null;
  quantityOrdered: number | null;
  quantityReceived: number;
  unitPrice: number | null;
  amount: number | null;
  syncedAt: string | null;
}

interface PurchaseOrderStatusUpdateInput {
  vendorId: string;
  orderNumber: string;
  status:
    | 'closed'
    | 'partially_received'
    | 'pending'
    | 'delivered'
    | 'received_pending_billing';
  syncedAt?: string | null;
  lines?: PurchaseOrderStatusLineUpdateInput[];
}

const NETSUITE_PURCHASE_ORDER_STATUSES: Record<
  string,
  PurchaseOrderStatusUpdateInput['status']
> = {
  CERRADA: 'closed',
  CLOSED: 'closed',
  'PARCIALMENTE RECIBIDA': 'partially_received',
  'PENDING BILLING/PARTIALLY RECEIVED': 'partially_received',
  'PENDING BILLING / PARTIALLY RECEIVED': 'partially_received',
  'RECEPCIÓN PENDIENTE': 'pending',
  'PENDING RECEIPT': 'pending',
  'TOTALMENTE FACTURADA': 'delivered',
  'FULLY BILLED': 'delivered',
  'PENDING BILL': 'received_pending_billing',
  'PENDING BILLING': 'received_pending_billing',
  'RECIBIDA, PENDIENTE DE FACTURACIÓN': 'received_pending_billing',
};

function isRecord(value: unknown): value is RecordData {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value)
  );
}

function firstPresent(...values: unknown[]): unknown {
  return values.find(
    (value) =>
      value !== undefined &&
      value !== null &&
      (typeof value !== 'string' || value.trim() !== ''),
  );
}

function requiredText(
  value: unknown,
  label: string,
  maxLength = 500,
): string {
  if (
    (typeof value !== 'string' && typeof value !== 'number') ||
    !String(value).trim()
  ) {
    throw new BadRequestException(`${label} es obligatorio.`);
  }

  const result = String(value).trim();

  if (result.length > maxLength) {
    throw new BadRequestException(
      `${label} excede la longitud permitida.`,
    );
  }

  return result;
}

function normalizePurchaseOrderNumber(value: string): string {
  return value.replace(/\s+/g, '').toUpperCase();
}

function extractReturningRow<T>(result: unknown): T | null {
  if (!Array.isArray(result) || result.length === 0) {
    return null;
  }
  const first = result[0];
  if (Array.isArray(first)) {
    return (first[0] as T | undefined) ?? null;
  }
  return (first as T | undefined) ?? null;
}

function parsePurchaseOrderStatusUpdates(
  value: unknown,
): PurchaseOrderStatusUpdateInput[] {
  if (!isRecord(value) || !Array.isArray(value.orders) || value.orders.length === 0) {
    throw new BadRequestException(
      'El cuerpo debe incluir al menos una orden en el arreglo "orders".',
    );
  }

  const identities = new Set<string>();
  return value.orders.map((item, index) => {
    if (!isRecord(item)) {
      throw new BadRequestException(
        `La orden ${index + 1} no tiene un formato válido.`,
      );
    }

    const vendorId = requiredText(
      item.vendorId,
      `El ID del proveedor en NetSuite de la orden ${index + 1}`,
      100,
    );
    const orderNumber = normalizePurchaseOrderNumber(
      requiredText(
        item.orderNumber,
        `El número de orden de la orden ${index + 1}`,
        200,
      ),
    );
    const sourceStatus = requiredText(
      item.status,
      `El estado de NetSuite de la orden ${index + 1}`,
      100,
    )
      .replace(/\s+/g, ' ')
      .toLocaleUpperCase('es-MX');
    const status = NETSUITE_PURCHASE_ORDER_STATUSES[sourceStatus];

    if (!status) {
      throw new BadRequestException(
        `El estado de NetSuite de la orden ${index + 1} no está soportado.`,
      );
    }

    const identity = `${vendorId}|${orderNumber}`;
    if (identities.has(identity)) {
      throw new BadRequestException(
        `La orden ${index + 1} está repetida en la petición.`,
      );
    }
    identities.add(identity);

    let lines: PurchaseOrderStatusLineUpdateInput[] | undefined;
    if (Array.isArray(item.lines)) {
      lines = [];
      for (const rawLine of item.lines) {
        if (!isRecord(rawLine)) continue;
        const rawQty = firstPresent(
          rawLine.quantityReceived,
          rawLine.quantity_received,
          rawLine['Cantidad Recibida'],
        );
        if (rawQty === undefined) continue;
        const qty = Number(rawQty);
        if (!Number.isFinite(qty) || qty < 0) {
          throw new BadRequestException(
            `La cantidad recibida de una partida en la orden ${index + 1} no es válida.`,
          );
        }
        const lineIdRaw = firstPresent(rawLine.lineId, rawLine.netsuiteLineId, rawLine['ID de línea']);
        const itemIdRaw = firstPresent(rawLine.itemId, rawLine.item_id, rawLine.item, rawLine['Artículo']);
        const itemNameRaw = firstPresent(rawLine.itemName, rawLine.item_name, rawLine.sku, rawLine['Artículo']);
        const lineId = lineIdRaw !== undefined ? String(lineIdRaw).trim() : null;
        const itemId = itemIdRaw !== undefined ? String(itemIdRaw).trim() : null;
        const itemName = itemNameRaw !== undefined ? String(itemNameRaw).trim() : itemId;
        if (!lineId && !itemId && !itemName) continue;
        const lineNumRaw = firstPresent(rawLine.lineNumber, rawLine.line_number);
        const qtyOrdRaw = firstPresent(rawLine.quantityOrdered, rawLine.quantity_ordered, rawLine['Cantidad Ordenada']);
        const unitPriceRaw = firstPresent(rawLine.unitPrice, rawLine.unit_price, rawLine['Precio unitario']);
        const amountRaw = firstPresent(rawLine.amount, rawLine['Importe Ordenado'], rawLine['Importe']);
        const descRaw = firstPresent(rawLine.description, rawLine['Descripción']);
        const unitRaw = firstPresent(rawLine.unit, rawLine.units, rawLine['Unidad']);
        const lineSyncedRaw = firstPresent(rawLine.syncedAt, rawLine.updatedAt, rawLine.lastModifiedDate);
        lines.push({
          lineId,
          lineNumber: lineNumRaw !== undefined && Number.isFinite(Number(lineNumRaw)) ? Number(lineNumRaw) : null,
          itemId,
          itemName,
          description: descRaw !== undefined ? String(descRaw).trim() : null,
          unit: unitRaw !== undefined ? String(unitRaw).trim() : null,
          quantityOrdered: qtyOrdRaw !== undefined && Number.isFinite(Number(qtyOrdRaw)) ? Number(qtyOrdRaw) : null,
          quantityReceived: qty,
          unitPrice: unitPriceRaw !== undefined && Number.isFinite(Number(unitPriceRaw)) ? Number(unitPriceRaw) : null,
          amount: amountRaw !== undefined && Number.isFinite(Number(amountRaw)) ? Number(amountRaw) : null,
          syncedAt: lineSyncedRaw !== undefined ? String(lineSyncedRaw).trim() : null,
        });
      }
    }

    const orderSyncedRaw = firstPresent(item.syncedAt, item.updatedAt, item.lastModifiedDate);
    const syncedAt = orderSyncedRaw !== undefined ? String(orderSyncedRaw).trim() : null;

    return { vendorId, orderNumber, status, ...(syncedAt ? { syncedAt } : {}), ...(lines ? { lines } : {}) };
  });
}

function optionalText(
  value: unknown,
  label: string,
  maxLength = 2000,
): string | null {
  if (value === undefined || value === null || value === '') {
    return null;
  }

  if (typeof value !== 'string' && typeof value !== 'number') {
    throw new BadRequestException(`${label} debe ser texto.`);
  }

  const result = String(value).trim();

  if (result.length > maxLength) {
    throw new BadRequestException(
      `${label} excede la longitud permitida.`,
    );
  }

  return result || null;
}

function decimalValue(
  value: unknown,
  label: string,
  defaultValue = '0',
): string {
  if (value === undefined || value === null || value === '') {
    return defaultValue;
  }

  const result = String(value).trim();

  if (!result || !Number.isFinite(Number(result))) {
    throw new BadRequestException(
      `${label} debe ser una cantidad numérica válida.`,
    );
  }

  return result;
}

function optionalQuantity(value: unknown): string | null {
  if (
    value === undefined ||
    value === null ||
    (typeof value === 'string' && value.trim() === '')
  ) {
    return null;
  }

  if (typeof value !== 'string' && typeof value !== 'number') {
    return null;
  }

  const result = String(value).trim();
  const quantity = Number(result);
  return Number.isFinite(quantity) && quantity >= 0 ? result : null;
}

function persistedQuantity(value: unknown): number | null {
  if (
    (typeof value !== 'string' && typeof value !== 'number') ||
    (typeof value === 'string' && value.trim() === '')
  ) {
    return null;
  }

  const quantity = Number(value);
  return Number.isFinite(quantity) && quantity >= 0 ? quantity : null;
}

function calculatePurchaseOrderStatus(
  lines: Array<{
    quantity_ordered: unknown;
    quantity_received: unknown;
  }>,
): 'pending' | 'partially_received' | 'received' | 'unknown' {
  if (lines.length === 0) return 'unknown';

  let hasReceivedQuantity = false;
  let hasPendingQuantity = false;

  for (const line of lines) {
    const ordered = persistedQuantity(line.quantity_ordered);
    const received = persistedQuantity(line.quantity_received);
    if (ordered === null || ordered <= 0 || received === null) {
      return 'unknown';
    }

    hasReceivedQuantity ||= received > 0;
    hasPendingQuantity ||= received < ordered;
  }

  if (!hasPendingQuantity) return 'received';
  return hasReceivedQuantity ? 'partially_received' : 'pending';
}

function optionalInteger(
  value: unknown,
  label: string,
): number | null {
  if (value === undefined || value === null || value === '') {
    return null;
  }

  const result = Number(value);

  if (!Number.isInteger(result)) {
    throw new BadRequestException(`${label} debe ser un número entero.`);
  }

  return result;
}

function optionalDate(
  value: unknown,
  label: string,
): string | null {
  const result = optionalText(value, label, 50);

  if (!result) return null;

  // Conserva fechas ISO o formatos de fecha devueltos por NetSuite.
  return /^\d{4}-\d{2}-\d{2}T/.test(result)
    ? result.substring(0, 10)
    : result;
}

function parsePurchaseOrder(value: unknown): PurchaseOrderInput {
  if (!isRecord(value)) {
    throw new BadRequestException(
      'Los datos de la orden de compra no son válidos.',
    );
  }

  const supplierId = requiredText(
    value.supplierId,
    'El ID interno del proveedor',
    36,
  );

  if (
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
      supplierId,
    )
  ) {
    throw new BadRequestException(
      'El ID del proveedor debe ser un UUID válido.',
    );
  }

  if (!Array.isArray(value.lines)) {
    throw new BadRequestException(
      'La orden debe incluir un arreglo de partidas.',
    );
  }
  if (value.lines.length === 0) {
    throw new BadRequestException(
      'La orden debe incluir al menos una partida de NetSuite.',
    );
  }

  const lineIds = new Set<string>();
  const lines = value.lines.map((item, index) => {
    if (!isRecord(item)) {
      throw new BadRequestException(
        `La partida ${index + 1} no tiene un formato válido.`,
      );
    }

    const nestedItem = isRecord(item.item) ? item.item : null;
    const quantity = optionalQuantity(
      firstPresent(
        item.quantity,
        item.quantityOrdered,
        item.quantity_ordered,
        item.orderedQuantity,
        item.ordered_quantity,
      ),
    );

    const quantityReceived = optionalQuantity(
      firstPresent(
        item.quantityReceived,
        item.quantity_received,
        item.quantityreceived,
        item.receivedQuantity,
        item.received_quantity,
      ),
    );

    const lineId = requiredText(
      firstPresent(
        item.lineId,
        item.line_id,
        item.netsuiteLineId,
        item.netsuite_line_id,
        item.lineNumber,
        item.line_number,
        item.lineNum,
      ),
      `ID de NetSuite de la partida ${index + 1}`,
      200,
    );
    if (lineIds.has(lineId)) {
      throw new BadRequestException(
        `El ID de NetSuite de la partida ${index + 1} está repetido.`,
      );
    }
    lineIds.add(lineId);

    return {
      lineId,
      lineNumber: optionalInteger(
        firstPresent(
          item.lineNumber,
          item.line_number,
          item.lineNum,
          item.sequenceNumber,
          item.sequence_number,
        ),
        `Número de partida ${index + 1}`,
      ),
      itemId: optionalText(
        firstPresent(item.itemId, item.itemInternalId, nestedItem?.internalId, nestedItem?.id),
        'ID del artículo',
        200,
      ),
      sku: optionalText(
        firstPresent(item.sku, item.itemName, item.item_name, item.itemDisplayName, nestedItem?.name, nestedItem?.itemName),
        'Código del artículo',
        500,
      ),
      description: optionalText(
        firstPresent(
          item.description,
          item.descripcion,
          item.itemDescription,
          item.item_description,
          item.itemdescription,
          item.salesDescription,
          item.sales_description,
          item.purchaseDescription,
          item.purchase_description,
          item.memo,
          item.displayName,
          item.itemDisplayName,
          nestedItem?.description,
          nestedItem?.salesDescription,
          nestedItem?.purchaseDescription,
          nestedItem?.displayName,
          nestedItem?.fullName,
        ),
        'Descripción del artículo',
      ),
      quantity,
      quantityReceived,
      unitPrice: decimalValue(
        firstPresent(item.unitPrice, item.unit_price, item.rate),
        'Precio unitario',
      ),
      amount: decimalValue(
        firstPresent(item.amount, item.grossAmount, item.gross_amount),
        'Importe',
      ),
      units: optionalText(firstPresent(item.units, item.unit, item.unitName), 'Unidad', 100),
    };
  });
  const orderNumber = normalizePurchaseOrderNumber(
    requiredText(value.orderNumber, 'Número de orden de compra', 200),
  );
  const vendorId = requiredText(
    value.vendorId,
    'ID del proveedor en NetSuite',
    100,
  );
  requiredText(value.netsuiteId, 'ID interno de NetSuite', 200);

  return {
    netsuiteId: requiredText(
      `${vendorId}|${orderNumber}`,
      'ID interno de NetSuite',
      200,
    ),
    orderNumber,
    vendorId,
    supplierId,
    orderDate: optionalDate(value.orderDate, 'Fecha de la orden'),
    deliveryDate: optionalDate(
      value.deliveryDate,
      'Fecha prevista de entrega',
    ),
    status: optionalText(value.status, 'Estado', 100) ?? 'pending',
    total: decimalValue(value.total, 'Total de la orden'),
    currency: optionalText(value.currency, 'Moneda', 20) ?? 'MXN',
    lines,
  };
}

@Injectable()
export class N8nIntegrationService {
  constructor(
    @InjectDataSource()
    private readonly dataSource: DataSource,
    @Optional()
    private readonly appointmentsService?: AppointmentsService,
  ) {}

  async findActiveSuppliersForN8n(): Promise<RecordData[]> {
    return (await this.dataSource.query(`
      SELECT
        id,
        netsuite_vendor_id,
        supplier_code,
        name,
        active
      FROM suppliers
      WHERE active = TRUE
        AND netsuite_vendor_id IS NOT NULL
        AND BTRIM(netsuite_vendor_id) <> ''
      ORDER BY name ASC
    `)) as RecordData[];
  }

  async consultarOrdenDiagnostico(orderNumber: string) {
  const orders = await this.dataSource.query(
    `
    SELECT
      po.id,
      po.netsuite_internal_id,
      po.po_number,
      po.supplier_id,
      s.name AS proveedor_actual,
      s.netsuite_vendor_id,
      po.total_amount,
      po.status
    FROM purchase_orders po
    LEFT JOIN suppliers s ON s.id = po.supplier_id
    WHERE po.po_number = $1
    `,
    [orderNumber],
  );

  const lines = await this.dataSource.query(
    `
    SELECT
      pol.netsuite_line_id,
      pol.line_number,
      pol.item_name,
      pol.quantity_ordered,
      pol.quantity_received,
      pol.amount
    FROM purchase_order_lines pol
    INNER JOIN purchase_orders po
      ON po.id = pol.purchase_order_id
    WHERE po.po_number = $1
    ORDER BY pol.line_number ASC
    `,
    [orderNumber],
  );

  return { orders, lines };
}

  async syncPurchaseOrder(value: unknown): Promise<RecordData> {
    const input = parsePurchaseOrder(value);

    return this.dataSource.transaction(async (manager) => {
      await this.validateSupplier(manager, input);

      await manager.query(
        'SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))',
        [input.supplierId, input.orderNumber],
      );

      const identityRows = (await manager.query(
        `
        SELECT
          id,
          supplier_id,
          po_number,
          netsuite_internal_id
        FROM public.purchase_orders
        WHERE (
          supplier_id = $1
          AND UPPER(REGEXP_REPLACE(BTRIM(po_number), '[[:space:]]+', '', 'g')) = $2
        )
        OR netsuite_internal_id = $3
        FOR UPDATE
        `,
        [input.supplierId, input.orderNumber, input.netsuiteId],
      )) as Array<{
        id: string;
        supplier_id: string;
        po_number: string;
        netsuite_internal_id: string;
      }>;

      const matchingOrders = identityRows.filter(
        (row) =>
          row.supplier_id === input.supplierId &&
          normalizePurchaseOrderNumber(row.po_number) === input.orderNumber,
      );

      if (matchingOrders.length > 1) {
        throw new ConflictException({
          code: 'PURCHASE_ORDER_IDENTITY_CONFLICT',
          message:
            'Hay varios registros para el mismo proveedor y número de OC. No se modificó ninguno; requiere conciliación.',
          supplierId: input.supplierId,
          orderNumber: input.orderNumber,
          candidates: matchingOrders.map((row) => ({
            id: row.id,
            netsuiteInternalId: row.netsuite_internal_id,
            poNumber: row.po_number,
          })),
        });
      }

      const canonicalKeyCollision = identityRows.find(
        (row) =>
          row.netsuite_internal_id === input.netsuiteId &&
          !matchingOrders.some((match) => match.id === row.id),
      );
      if (canonicalKeyCollision) {
        throw new ConflictException({
          code: 'PURCHASE_ORDER_CANONICAL_KEY_CONFLICT',
          message:
            'La clave canónica de la OC ya pertenece a otro proveedor o número de orden.',
          attempted: {
            netsuiteId: input.netsuiteId,
            supplierId: input.supplierId,
            orderNumber: input.orderNumber,
          },
          existing: canonicalKeyCollision,
        });
      }

      const existingOrder = matchingOrders[0];
      const orderResult = existingOrder
        ? await manager.query(
            `
            UPDATE public.purchase_orders
            SET
              netsuite_internal_id = $2,
              po_number = $3,
              order_date = CASE
                WHEN $4::date IS NOT NULL THEN $4::date
                ELSE COALESCE(order_date, CURRENT_DATE)
              END,
              expected_delivery_date = COALESCE(
                supplier_commitment_date_override,
                $5::date
              ),
              initial_expected_delivery_date = COALESCE(
                initial_expected_delivery_date,
                $5::date
              ),
              total_amount = $6::numeric,
              currency = $7,
              updated_at = NOW()
            WHERE id = $1
            RETURNING id, supplier_id
            `,
            [
              existingOrder.id,
              input.netsuiteId,
              input.orderNumber,
              input.orderDate,
              input.deliveryDate,
              input.total,
              input.currency,
            ],
          )
        : await manager.query(
            `
            INSERT INTO public.purchase_orders (
              netsuite_internal_id,
              po_number,
              supplier_id,
              order_date,
              expected_delivery_date,
              initial_expected_delivery_date,
              status,
              total_amount,
              currency
            )
            VALUES (
              $1, $2, $3, COALESCE($4::date, CURRENT_DATE),
              $5::date, $5::date, $6, $7::numeric, $8
            )
            RETURNING id, supplier_id
            `,
            [
              input.netsuiteId,
              input.orderNumber,
              input.supplierId,
              input.orderDate,
              input.deliveryDate,
              input.status,
              input.total,
              input.currency,
            ],
          );

      // TypeORM UPDATE ... RETURNING returns [rows, affectedCount], whereas INSERT ... RETURNING returns rows.
      const order = extractReturningRow<{ id?: string; supplier_id?: string }>(
        orderResult,
      );
      if (!order || typeof order.id !== 'string' || !order.id.trim()) {
        throw new ConflictException({
          code: 'PURCHASE_ORDER_SYNC_CONFLICT',
          message: 'No se pudo recuperar el UUID interno de la orden de compra.',
          netsuiteId: input.netsuiteId,
          supplierId: input.supplierId,
          orderNumber: input.orderNumber,
        });
      }

      for (const line of input.lines) {
        const itemNeedle = (line.itemId ?? line.sku ?? '')
          .trim()
          .toUpperCase()
          .replace(/^.*:\s*/, '');
        const existingLines = (await manager.query(
          `
          SELECT id, netsuite_line_id
          FROM purchase_order_lines
          WHERE purchase_order_id = $1
            AND (
              netsuite_line_id = $2
              OR (
                $3 <> ''
                AND (
                  UPPER(BTRIM(COALESCE(item_id, ''))) = $3
                  OR UPPER(BTRIM(COALESCE(item_name, ''))) = $3
                  OR REGEXP_REPLACE(UPPER(BTRIM(COALESCE(item_name, ''))), '^.*:\\s*', '') = $3
                )
                AND (
                  $4::numeric IS NULL
                  OR quantity_ordered = $4::numeric
                )
              )
            )
          `,
          [order.id, line.lineId, itemNeedle, line.quantity],
        )) as Array<{ id: string; netsuite_line_id: string }>;

        if (existingLines.length > 1) {
          throw new ConflictException({
            code: 'PURCHASE_ORDER_LINE_IDENTITY_CONFLICT',
            message:
              'Hay varias partidas equivalentes en la misma orden de compra; requiere conciliación antes de sincronizar.',
            orderId: order.id,
            orderNumber: input.orderNumber,
            item: itemNeedle,
          });
        }

        if (existingLines.length === 1) {
          await manager.query(
            `
            UPDATE purchase_order_lines
            SET line_number = $2,
                item_id = COALESCE($3, item_id),
                item_name = COALESCE($4, item_name),
                description = COALESCE(NULLIF(BTRIM($5), ''), description),
                quantity_ordered = COALESCE($6::numeric, quantity_ordered),
                quantity_received = COALESCE($7::numeric, quantity_received),
                unit = COALESCE($8, unit),
                unit_price = COALESCE($9::numeric, unit_price),
                amount = COALESCE($10::numeric, amount),
                updated_at = NOW()
            WHERE id = $1
            `,
            [
              existingLines[0].id,
              line.lineNumber,
              line.itemId,
              line.sku,
              line.description,
              line.quantity,
              line.quantityReceived,
              line.units,
              line.unitPrice,
              line.amount,
            ],
          );
          continue;
        }

        await manager.query(
          `
          INSERT INTO purchase_order_lines (
            purchase_order_id,
            netsuite_line_id,
            line_number,
            item_id,
            item_name,
            description,
            quantity_ordered,
            quantity_received,
            unit,
            unit_price,
            amount
          )
          VALUES (
            $1, $2, $3, $4, $5, $6,
            $7::numeric, $8::numeric, $9, $10::numeric, $11::numeric
          )
          ON CONFLICT (
            purchase_order_id,
            netsuite_line_id
          )
          DO UPDATE SET
            line_number = EXCLUDED.line_number,
            item_id = EXCLUDED.item_id,
            item_name = EXCLUDED.item_name,
            description = COALESCE(
              NULLIF(BTRIM(EXCLUDED.description), ''),
              purchase_order_lines.description
            ),
            quantity_ordered = COALESCE(
              EXCLUDED.quantity_ordered,
              purchase_order_lines.quantity_ordered
            ),
            quantity_received = COALESCE(
              EXCLUDED.quantity_received,
              purchase_order_lines.quantity_received
            ),
            unit = EXCLUDED.unit,
            unit_price = EXCLUDED.unit_price,
            amount = EXCLUDED.amount,
            updated_at = NOW()
          `,
          [
            order.id,
            line.lineId,
            line.lineNumber,
            line.itemId,
            line.sku,
            line.description,
            line.quantity,
            line.quantityReceived,
            line.units,
            line.unitPrice,
            line.amount,
          ],
        );
      }

      const persistedLines = (await manager.query(
        `
        SELECT quantity_ordered, quantity_received
        FROM public.purchase_order_lines
        WHERE purchase_order_id = $1
        ORDER BY line_number ASC, netsuite_line_id ASC
        `,
        [order.id],
      )) as Array<{
        quantity_ordered: string | number | null;
        quantity_received: string | number | null;
      }>;

      const computedStatus = calculatePurchaseOrderStatus(persistedLines);

      const statusRows = (await manager.query(
        `
        UPDATE public.purchase_orders
        SET
          status = CASE
            WHEN status_source = 'netsuite_status_sync' THEN status
            ELSE $2
          END,
          updated_at = CASE
            WHEN status_source = 'netsuite_status_sync' THEN updated_at
            ELSE NOW()
          END
        WHERE id = $1
        RETURNING status
        `,
        [order.id, computedStatus],
      )) as Array<{ status: string }>;

      return {
        received: true,
        purchaseOrderId: order.id,
        netsuiteId: input.netsuiteId,
        orderNumber: input.orderNumber,
        linesProcessed: input.lines.length,
        computedStatus,
        status: statusRows[0]?.status ?? computedStatus,
      };
    });
  }

  async updatePurchaseOrderStatuses(value: unknown): Promise<RecordData> {
    const updates = parsePurchaseOrderStatusUpdates(value);
    const results: Array<RecordData | undefined> = updates.map(() => undefined);
    const orderedUpdates = updates
      .map((update, index) => ({ update, index }))
      .sort((a, b) =>
        `${a.update.vendorId}|${a.update.orderNumber}`.localeCompare(
          `${b.update.vendorId}|${b.update.orderNumber}`,
        ),
      );

    await this.dataSource.transaction(async (manager) => {
      for (const { update, index } of orderedUpdates) {
        const matchingOrders = (await manager.query(
          `
          SELECT po.id, po.po_number
          FROM public.purchase_orders po
          INNER JOIN public.suppliers s ON s.id = po.supplier_id
          WHERE s.netsuite_vendor_id = $1
            AND UPPER(REGEXP_REPLACE(BTRIM(po.po_number), '[[:space:]]+', '', 'g')) = $2
          FOR UPDATE OF po
          `,
          [update.vendorId, update.orderNumber],
        )) as Array<{ id: string; po_number: string }>;

        if (matchingOrders.length > 1) {
          throw new ConflictException({
            code: 'PURCHASE_ORDER_IDENTITY_CONFLICT',
            message:
              'Hay varios registros para el mismo proveedor y número de OC. No se modificó ninguno; requiere conciliación.',
            vendorId: update.vendorId,
            orderNumber: update.orderNumber,
          });
        }

        const order = matchingOrders[0];
        if (!order) {
          results[index] = {
            vendorId: update.vendorId,
            orderNumber: update.orderNumber,
            status: update.status,
            updated: false,
            reason: 'not_found',
          };
          continue;
        }

        await manager.query(
          `
          UPDATE public.purchase_orders
          SET status = $2,
              status_source = 'netsuite_status_sync',
              updated_at = NOW()
          WHERE id = $1
          `,
          [order.id, update.status],
        );

        let linesInserted = 0;
        let linesUpdated = 0;
        let linesSkipped = 0;
        const skippedDetails: Array<RecordData> = [];
        if (update.lines && update.lines.length > 0) {
          for (const line of update.lines) {
            const itemNeedle = (line.itemId ?? line.itemName ?? '')
              .trim()
              .toUpperCase()
              .replace(/^.*:\s*/, '');
            let matchedLines = line.lineId
              ? ((await manager.query(
                  `SELECT id, quantity_received, updated_at FROM public.purchase_order_lines
                   WHERE purchase_order_id = $1 AND netsuite_line_id = $2`,
                  [order.id, line.lineId],
                )) as Array<{ id: string; quantity_received: string | number | null; updated_at?: string | Date | null }>)
              : [];

            // Fallback to unambiguous historical SYN- line only if no exact netsuite_line_id match
            if (matchedLines.length === 0 && itemNeedle) {
              matchedLines = (await manager.query(
                `SELECT id, quantity_received, updated_at FROM public.purchase_order_lines
                 WHERE purchase_order_id = $1
                   AND netsuite_line_id LIKE 'SYN-%'
                   AND (
                     UPPER(BTRIM(COALESCE(item_id, ''))) = $2
                     OR UPPER(BTRIM(COALESCE(item_name, ''))) = $2
                     OR REGEXP_REPLACE(UPPER(BTRIM(COALESCE(item_name, ''))), '^.*:\\s*', '') = $2
                   )
                   AND ($3::numeric IS NULL OR quantity_ordered = $3::numeric)`,
                [order.id, itemNeedle, line.quantityOrdered],
              )) as Array<{ id: string; quantity_received: string | number | null; updated_at?: string | Date | null }>;
            }

            if (matchedLines.length > 1) {
              linesSkipped += 1;
              skippedDetails.push({
                ...(line.lineId ? { lineId: line.lineId } : {}),
                ...(line.itemId ? { itemId: line.itemId } : {}),
                reason: 'ambiguous_multiple_lines',
                matchCount: matchedLines.length,
              });
              continue;
            }

            if (matchedLines.length === 1) {
              const incomingTs = Date.parse(line.syncedAt ?? update.syncedAt ?? '');
              const currentTs = matchedLines[0].updated_at
                ? new Date(matchedLines[0].updated_at).getTime()
                : NaN;
              if (Number.isFinite(incomingTs) && Number.isFinite(currentTs) && incomingTs < currentTs) {
                linesSkipped += 1;
                skippedDetails.push({
                  ...(line.lineId ? { lineId: line.lineId } : {}),
                  ...(line.itemId ? { itemId: line.itemId } : {}),
                  reason: 'stale_snapshot_ignored',
                });
                continue;
              }

              const resolvedUnitPrice =
                line.unitPrice !== null && Number.isFinite(line.unitPrice) && line.unitPrice >= 0
                  ? line.unitPrice
                  : line.amount !== null &&
                      Number.isFinite(line.amount) &&
                      line.amount >= 0 &&
                      line.quantityOrdered !== null &&
                      line.quantityOrdered > 0
                    ? Number((line.amount / line.quantityOrdered).toFixed(4))
                    : null;

              await manager.query(
                `UPDATE public.purchase_order_lines
                 SET quantity_received = $2,
                     unit_price = COALESCE(unit_price, $3::numeric),
                     updated_at = NOW()
                 WHERE id = $1`,
                [matchedLines[0].id, line.quantityReceived, resolvedUnitPrice],
              );
              linesUpdated += 1;
              continue;
            }

            // Missing line: require real NetSuite lineId and quantityOrdered (never insert solely by itemId/quantityOrdered).
            if (!line.lineId || line.lineId.startsWith('SYN-') || line.quantityOrdered === null) {
              linesSkipped += 1;
              skippedDetails.push({
                ...(line.lineId ? { lineId: line.lineId } : {}),
                ...(line.itemId ? { itemId: line.itemId } : {}),
                reason: !line.lineId || line.lineId.startsWith('SYN-')
                  ? 'missing_netsuite_line_id'
                  : 'insufficient_line_data',
              });
              continue;
            }

            const resolvedUnitPrice =
              line.unitPrice !== null && Number.isFinite(line.unitPrice) && line.unitPrice >= 0
                ? line.unitPrice
                : line.amount !== null &&
                    Number.isFinite(line.amount) &&
                    line.amount >= 0 &&
                    line.quantityOrdered > 0
                  ? Number((line.amount / line.quantityOrdered).toFixed(4))
                  : null;

            await manager.query(
              `INSERT INTO public.purchase_order_lines (
                 purchase_order_id,
                 netsuite_line_id,
                 line_number,
                 item_id,
                 item_name,
                 description,
                 quantity_ordered,
                 quantity_received,
                 unit,
                 unit_price,
                 amount
               )
               VALUES ($1, $2, $3, $4, $5, $6, $7::numeric, $8::numeric, $9, $10::numeric, $11::numeric)
               ON CONFLICT (purchase_order_id, netsuite_line_id) DO NOTHING`,
              [
                order.id,
                line.lineId,
                line.lineNumber,
                line.itemId,
                line.itemName ?? line.itemId,
                line.description,
                line.quantityOrdered,
                line.quantityReceived,
                line.unit,
                resolvedUnitPrice,
                line.amount,
              ],
            );
            linesInserted += 1;
          }

          if (linesInserted > 0 || linesUpdated > 0) {
            await manager.query(
              `UPDATE public.purchase_orders
               SET total_amount = COALESCE(
                 (SELECT SUM(amount) FROM public.purchase_order_lines WHERE purchase_order_id = $1 AND amount IS NOT NULL),
                 total_amount
               ),
               updated_at = NOW()
               WHERE id = $1`,
              [order.id],
            );
          }
        }

        results[index] = {
          vendorId: update.vendorId,
          orderNumber: update.orderNumber,
          status: update.status,
          updated: true,
          ...(update.lines
            ? {
                linesInserted,
                linesUpdated,
                linesSkipped,
                ...(skippedDetails.length > 0 ? { skippedDetails } : {}),
              }
            : {}),
        };
      }
    });

    const completedResults = results.filter(
      (result): result is RecordData => result !== undefined,
    );
    const updated = completedResults.filter((result) => result.updated === true).length;
    return {
      received: true,
      updated,
      notFound: completedResults.length - updated,
      results: completedResults,
    };
  }

  private async validateSupplier(
    manager: EntityManager,
    input: PurchaseOrderInput,
  ): Promise<void> {
    const rows = (await manager.query(
      `
      SELECT id, netsuite_vendor_id
      FROM suppliers
      WHERE id = $1
        AND active = TRUE
      LIMIT 1
      `,
      [input.supplierId],
    )) as Array<{
      id: string;
      netsuite_vendor_id: string | null;
    }>;

    const supplier = rows[0];

    if (!supplier) {
      throw new NotFoundException(
        'El proveedor no existe o se encuentra inactivo.',
      );
    }

    if (supplier.netsuite_vendor_id !== input.vendorId) {
      throw new ConflictException(
        'El ID de NetSuite no corresponde al proveedor registrado.',
      );
    }
  }

  async getPurchaseOrdersCompareContext(value: unknown): Promise<RecordData> {
    if (!this.appointmentsService) {
      throw new Error('AppointmentsService no está disponible.');
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new BadRequestException('El cuerpo de la petición no es válido.');
    }
    const body = value as Record<string, unknown>;
    const supplierId = typeof body.supplierId === 'string' ? body.supplierId.trim() : '';
    const bookingId = typeof body.bookingId === 'string' ? body.bookingId.trim() : '';
    const uuidRegex =
      /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

    if (!uuidRegex.test(supplierId)) {
      throw new BadRequestException('supplierId debe ser un UUID válido.');
    }
    if (!uuidRegex.test(bookingId)) {
      throw new BadRequestException('bookingId debe ser un UUID válido.');
    }
    const requestedOrderNumbers = body.orderNumbers === undefined || body.orderNumbers === null
      ? []
      : body.orderNumbers;
    if (
      !Array.isArray(requestedOrderNumbers) ||
      requestedOrderNumbers.length > 10 ||
      requestedOrderNumbers.some(
        (oc) => typeof oc !== 'string' || !oc.trim() || oc.length > 200,
      )
    ) {
      throw new BadRequestException(
        'orderNumbers debe ser un arreglo de hasta 10 órdenes de compra válidas.',
      );
    }

    const normalizedOrders = requestedOrderNumbers.map((oc) => String(oc).trim());

    // 1. Comprobar que el proveedor existe
    const supplierRows = (await this.dataSource.query(
      `SELECT id::text AS id, rfc FROM suppliers WHERE id = $1::uuid LIMIT 1`,
      [supplierId],
    )) as Array<{ id: string; rfc: string | null }>;
    if (!supplierRows[0]) {
      throw new NotFoundException('El proveedor no existe.');
    }

    // 2. Comprobar que el bookingId existe y pertenece al supplierId
    const bookingRows = (await this.dataSource.query(
      `SELECT id::text AS id, supplier_id::text AS supplier_id, order_numbers
       FROM portal_appointment_bookings
       WHERE id = $1::uuid
       LIMIT 1`,
      [bookingId],
    )) as Array<{
      id: string;
      supplier_id: string;
      order_numbers: string[] | null;
    }>;
    const booking = bookingRows[0];
    if (!booking) {
      throw new NotFoundException('La cita no existe.');
    }
    if (String(booking.supplier_id) !== String(supplierId)) {
      throw new ForbiddenException(
        'La cita no pertenece al proveedor indicado.',
      );
    }

    // 3 y 4. Obtener OCs asociadas a la cita y rechazar las que no pertenezcan
    const reservedOrderNumbers = (Array.isArray(booking.order_numbers) ? booking.order_numbers : [])
      .map((oc) => String(oc).trim())
      .filter(Boolean);
    const bookingOrdersSet = new Set(reservedOrderNumbers.map(normalizeReservedPurchaseOrderNumber));
    for (const oc of normalizedOrders) {
      if (!bookingOrdersSet.has(normalizeReservedPurchaseOrderNumber(oc))) {
        throw new BadRequestException(
          `La orden de compra ${oc} no está asociada a la cita.`,
        );
      }
    }

    const equivalenceRows = (await this.dataSource.query(
      `SELECT supplier_item_code, ganon_item_code, status
       FROM supplier_item_code_equivalences
       WHERE supplier_id = $1::uuid`,
      [supplierId],
    )) as Array<{
      supplier_item_code: string;
      ganon_item_code: string;
      status: string;
    }>;

    // 5. Reutilizar lógica compartida de AppointmentsService
    const { otherCommittedByLine, linesByOc, unauthorizedOrdersSet } =
      await this.appointmentsService.getPurchaseOrderComparisonContext(
        this.dataSource,
        {
          supplierId,
          orderNumbers: reservedOrderNumbers,
          excludeBookingId: bookingId,
        },
      );

    const orders: Array<{
      orderNumber: string;
      lines: Array<Record<string, unknown>>;
    }> = [];
    const missingOrders: string[] = [];
    const unauthorizedOrders: string[] = [];

    for (const oc of reservedOrderNumbers) {
      const ocKey = normalizeReservedPurchaseOrderNumber(oc);
      if (unauthorizedOrdersSet.has(ocKey)) {
        unauthorizedOrders.push(oc);
        continue;
      }
      const ocLines = linesByOc.get(ocKey);
      if (!ocLines || !ocLines.length) {
        missingOrders.push(oc);
        continue;
      }
      orders.push({
        orderNumber: oc,
        lines: ocLines.map((row) => {
          const ordered = Number(row.quantity_ordered || 0);
          const physicalDelivered = Number(row.physical_delivered || 0);
          const committed = otherCommittedByLine.get(row.line_id) || 0;
          const availableQuantity = Math.max(
            0,
            ordered - physicalDelivered - committed,
          );
          return {
            lineId: row.line_id,
            lineNumber:
              row.line_number !== null && row.line_number !== undefined
                ? Number(row.line_number)
                : null,
            itemName: row.item_name,
            description: row.description,
            unit: row.unit,
            unitPrice: Number(row.unit_price || 0),
            amount: Number(row.amount || 0),
            quantityOrdered: ordered,
            physicalDelivered,
            committedInConfirmedAppointments: committed,
            availableQuantity,
          };
        }),
      });
    }

    return {
      supplierId,
      bookingId,
      supplierRfc: supplierRows[0].rfc,
      requestedOrderNumbers: normalizedOrders,
      reservedOrderNumbers,
      itemCodeEquivalences: equivalenceRows,
      orders,
      missingOrders,
      unauthorizedOrders,
    };
  }
}
