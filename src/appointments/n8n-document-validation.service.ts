import { Injectable, Logger } from '@nestjs/common';
import JSZip from 'jszip';
import { InvoiceAnalysis } from './invoice-order-matcher';

export interface N8nDocumentFileInput {
  fileName: string;
  buffer: Buffer;
}

function firstText(...values: unknown[]): string {
  const value = values.find((candidate) =>
    (typeof candidate === 'string' && candidate.trim() !== '') ||
    typeof candidate === 'number',
  );
  if (typeof value === 'string') return value.trim();
  return typeof value === 'number' ? String(value) : '';
}

function firstScalar(...values: unknown[]): string | number | null {
  const value = values.find((candidate) =>
    (typeof candidate === 'string' && candidate.trim() !== '') ||
    typeof candidate === 'number',
  );
  return typeof value === 'string' || typeof value === 'number' ? value : null;
}

export interface N8nConsolidatedPartida {
  orderNumber: string;
  codigo: string;
  descripcion: string;
  unidad: string;
  claveUnidad?: string;
  cantidad: number;
  valorUnitario?: number;
  taxRate?: number;
  taxAmount?: number;
  importe?: number;
  facturaUuid: string;
  facturaFolio: string;
  archivoOrigen: string;
  numeroPartida?: string | number;
  codigoXml?: string;
  codigoPdf?: string;
  codigoProveedorPdf?: string;
  descripcionXml?: string;
  descripcionPdf?: string;
}

export interface N8nConsolidatedResponse {
  estadoGeneral: string;
  siguienteEtapa: string;
  facturasCount: number;
  ordenesCompraSet: string[];
  partidas: N8nConsolidatedPartida[];
  analyses: InvoiceAnalysis[];
  inconsistencias: string[];
  inconsistenciasDetalle: Array<Record<string, unknown>>;
  diagnosticoDocumentos?: Array<Record<string, unknown>>;
  inconsistenciasDocumentos?: Array<Record<string, unknown>>;
  duplicados: string[];
  raw: Record<string, unknown>;
}

function normalizeOc(value: unknown): string {
  return firstText(value)
    .trim()
    .toUpperCase();
}

function getOcNumber(value: unknown): string {
  if (typeof value === 'string') return normalizeOc(value);
  const oc = asRecord(value);
  return normalizeOc(
    oc.numero || oc.numeroOrdenCompra || oc.numeroOC ||
    oc.orderNumber || oc.oc || oc.ordenCompra,
  );
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function firstValue(...values: unknown[]): unknown {
  return values.find((value) =>
    value !== undefined && value !== null &&
    (typeof value !== 'string' || value.trim() !== ''),
  );
}

function rawDecimal(value: unknown): string | number | null {
  return typeof value === 'number' || typeof value === 'string'
    ? value
    : null;
}

function getInvoiceIdentifiers(
  value: Record<string, unknown>,
): { uuid: string; number: string } {
  const nestedInvoice = asRecord(value.factura);
  return {
    uuid: firstText(
      value.facturaUuid, value.uuidFactura, value.invoiceUuid,
      nestedInvoice.uuid, nestedInvoice.UUID,
    ),
    number: firstText(
      value.numeroFactura, value.facturaNumero, value.invoiceNumber,
      value.facturaFolio, value.folioFactura,
      nestedInvoice.numero, nestedInvoice.folio, nestedInvoice.numeroFactura,
    ),
  };
}

function recordsForInvoice(
  records: unknown[],
  facturaItem: Record<string, unknown>,
  facturaObj: Record<string, unknown>,
  invoiceCount: number,
): unknown[] {
  const invoiceUuid = firstText(facturaObj.uuid, facturaObj.UUID);
  const invoiceNumber = firstText(
    facturaObj.numero, facturaObj.folio, facturaObj.numeroFactura,
    facturaObj.serieFolio,
  );
  return records.filter((record) => {
    if (typeof record !== 'object' || record === null || Array.isArray(record)) {
      return invoiceCount === 1;
    }
    const identifiers = getInvoiceIdentifiers(record as Record<string, unknown>);
    if (identifiers.uuid || identifiers.number) {
      return Boolean(
        (identifiers.uuid && invoiceUuid &&
          identifiers.uuid.toUpperCase() === invoiceUuid.toUpperCase()) ||
        (identifiers.number && invoiceNumber &&
          identifiers.number.toUpperCase() === invoiceNumber.toUpperCase()),
      );
    }
    return invoiceCount === 1 || record === facturaItem;
  });
}

@Injectable()
export class N8nDocumentValidationService {
  private readonly logger = new Logger(N8nDocumentValidationService.name);

  async validateDocuments(params: {
    bookingId: string;
    validationAttemptId: string;
    supplierId: string;
    orderNumbers: string[];
    files: N8nDocumentFileInput[];
  }): Promise<N8nConsolidatedResponse> {
    const webhookUrl = String(process.env.N8N_DOCUMENT_WEBHOOK_URL || '').trim();
    const authHeader = String(process.env.N8N_DOCUMENT_AUTH_HEADER || '').trim();
    const authToken = String(process.env.N8N_DOCUMENT_AUTH_TOKEN || '').trim();

    if (!webhookUrl) {
      throw new Error('N8N_DOCUMENT_WEBHOOK_URL no está configurada en el backend.');
    }
    if (!authHeader || !authToken) {
      throw new Error(
        'Falta la configuración de autenticación del webhook de n8n (N8N_DOCUMENT_AUTH_HEADER / N8N_DOCUMENT_AUTH_TOKEN).',
      );
    }

    const zip = new JSZip();
    for (const file of params.files) {
      zip.file(file.fileName, file.buffer);
    }
    const zipBuffer = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });

    const formData = new FormData();
    formData.append(
      'data',
      new Blob([new Uint8Array(zipBuffer)], { type: 'application/zip' }),
      `cita-${params.bookingId}.zip`,
    );
    formData.append('bookingId', params.bookingId);
    formData.append('validationAttemptId', params.validationAttemptId);
    formData.append('supplierId', params.supplierId);
    formData.append('orderNumbers', JSON.stringify(params.orderNumbers));

    const headers: Record<string, string> = {
      [authHeader]: authToken,
    };

    const timeoutMs = Number(process.env.N8N_DOCUMENT_TIMEOUT_MS || 60000);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const response = await fetch(webhookUrl, {
        method: 'POST',
        headers,
        body: formData,
        signal: controller.signal,
      });

      const text = await response.text();
      const contentType = response.headers?.get?.('content-type') || 'unknown';
      const trimmed = text.replace(/^\uFEFF/, '').trim();
      const bodyKind = !trimmed
        ? 'empty'
        : /^<!doctype|^<html/i.test(trimmed)
          ? 'html'
          : trimmed.startsWith('{') || trimmed.startsWith('[')
            ? 'json'
            : 'text';

      if (!response.ok) {
        this.logger.warn(
          `n8n respondió HTTP ${response.status} (redirected=${Boolean(response.redirected)}, contentType=${contentType}, bodyLength=${text.length}, bodyKind=${bodyKind})`,
        );
        throw new Error(`n8n respondió ${response.status}: ${text.slice(0, 300)}`);
      }

      if (!trimmed) {
        this.logger.warn(
          `n8n respondió cuerpo vacío (HTTP ${response.status}, redirected=${Boolean(response.redirected)}, contentType=${contentType})`,
        );
        throw new Error('La respuesta de n8n no es un JSON válido.');
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch (parseError) {
        const parseMessage =
          parseError instanceof Error ? parseError.message : String(parseError);
        this.logger.warn(
          `Error al interpretar JSON de n8n (HTTP ${response.status}, redirected=${Boolean(response.redirected)}, contentType=${contentType}, bodyLength=${text.length}, bodyKind=${bodyKind}, parseError=${parseMessage})`,
        );
        throw new Error('La respuesta de n8n no es un JSON válido.');
      }

      const payload = Array.isArray(parsed) ? parsed[0] : parsed;
      if (!payload || typeof payload !== 'object') {
        throw new Error('La respuesta de n8n tiene un formato inesperado.');
      }

      return this.consolidateResponse(payload as Record<string, unknown>);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn(`Error validando documentos en n8n para cita ${params.bookingId}: ${message}`);
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  consolidateResponse(record: Record<string, unknown>): N8nConsolidatedResponse {
    const estadoGeneral = firstText(record.estadoGeneral);
    if (!estadoGeneral) {
      throw new Error('La respuesta de n8n no incluye estadoGeneral.');
    }

    const facturas = Array.isArray(record.facturas)
      ? record.facturas.map(asRecord)
      : [];
    const rootOcs = Array.isArray(record.ordenesCompra) ? record.ordenesCompra : null;
    const rootPartidas = Array.isArray(record.partidas) ? record.partidas : null;

    const ordenesSet = new Set<string>();
    for (const oc of rootOcs || []) {
      const ocNumber = getOcNumber(oc);
      if (ocNumber) ordenesSet.add(ocNumber);
    }
    const partidas: N8nConsolidatedPartida[] = [];
    const seenPartidas = new Set<string>();
    const inconsistencias: string[] = [];
    const inconsistenciasDetalle: Array<Record<string, unknown>> = [];
    const duplicados: string[] = [];
    const analyses: InvoiceAnalysis[] = [];

    const readDocumentRecords = (
      value: unknown,
    ): Array<Record<string, unknown>> =>
      Array.isArray(value)
        ? value.filter(
            (item): item is Record<string, unknown> =>
              item !== null &&
              typeof item === 'object' &&
              !Array.isArray(item),
          )
        : [];

    const diagnosticoDocumentos = readDocumentRecords(
      record.diagnosticoDocumentos,
    );

    const inconsistenciasDocumentos = readDocumentRecords(
      record.inconsistenciasDocumentos,
    );

    for (const field of [
      'inconsistencias',
      'inconsistenciasDetalle',
      'inconsistenciasDocumentos',
    ]) {
      const values = record[field];

      if (!Array.isArray(values)) continue;

      for (const value of values) {
        if (typeof value === 'string') {
          if (value.trim()) {
            inconsistencias.push(value.trim());
          }
          continue;
        }

        if (
          value !== null &&
          typeof value === 'object' &&
          !Array.isArray(value)
        ) {
          const detail = value as Record<string, unknown>;

          inconsistenciasDetalle.push(detail);

          const message = firstText(
            detail.mensaje,
            detail.descripcion,
            detail.message,
            detail.tipo,
          );

          inconsistencias.push(
            message || JSON.stringify(detail),
          );
        }
      }
    }

    for (const fItem of facturas) {
      const facturaObj =
        fItem.factura && typeof fItem.factura === 'object'
          ? (fItem.factura as Record<string, unknown>)
          : fItem;
      const proveedor = asRecord(fItem.proveedor);
      const emisor = asRecord(firstValue(facturaObj.emisor, fItem.emisor, fItem.proveedor));
      const receptor = asRecord(firstValue(facturaObj.receptor, fItem.receptor));
      const facturaUuid = firstText(facturaObj.uuid, facturaObj.UUID);
      const facturaFolio = firstText(
        facturaObj.numero,
        facturaObj.folio,
        facturaObj.numeroFactura,
        facturaObj.serieFolio,
      );
      const archivoOrigen = firstText(
        facturaObj.archivo, facturaObj.archivoOrigen, fItem.archivo,
      );
      const supplierRfc = firstText(
        facturaObj.rfcEmisor, facturaObj.RFCEmisor, facturaObj.rfcProveedor,
        facturaObj.RFCProveedor, fItem.rfcEmisor, fItem.RFCEmisor,
        fItem.rfcProveedor, fItem.RFCProveedor, emisor.rfc, emisor.RFC,
      );
      const supplierName = firstText(
        facturaObj.nombreEmisor, facturaObj.razonSocialEmisor,
        facturaObj.proveedorNombre, fItem.proveedorNombre,
        emisor.nombre, emisor.razonSocial, emisor.nombreFiscal,
        proveedor.nombre, proveedor.razonSocial,
      );
      const receiverRfc = firstText(
        facturaObj.rfcReceptor, facturaObj.RFCReceptor,
        fItem.rfcReceptor, fItem.RFCReceptor, receptor.rfc, receptor.RFC,
      );
      const invoiceOrderNumbers = new Set<string>();

      const estadoDoc = firstText(fItem.estadoDocumental);
      if (
        estadoDoc &&
        !['VALIDADO', 'DOCUMENTAL_VALIDADO'].includes(estadoDoc.toUpperCase())
      ) {
        inconsistencias.push(
          `Factura ${facturaFolio || facturaUuid || archivoOrigen || 'sin folio'}: ${estadoDoc}`,
        );
      }

      for (const field of ['resumenInconsistencias', 'inconsistencias', 'observaciones']) {
        if (Array.isArray(fItem[field])) {
          for (const inc of fItem[field] as unknown[]) {
            if (!inc) continue;
            if (typeof inc === 'object' && !Array.isArray(inc)) {
              const obj = inc as Record<string, unknown>;
              inconsistenciasDetalle.push(obj);
              const msg = firstText(
                obj.mensaje || obj.descripcion || obj.message || obj.tipo || '',
              );
              inconsistencias.push(msg || JSON.stringify(obj));
            } else {
              inconsistencias.push(firstText(inc));
            }
          }
        }
      }
      if (Array.isArray(fItem.resumenDuplicados)) {
        for (const dup of fItem.resumenDuplicados) {
          if (dup) duplicados.push(firstText(dup));
        }
      }

      const nestedOcs = Array.isArray(fItem.ordenesCompra)
        ? fItem.ordenesCompra
        : Array.isArray(facturaObj.ordenesCompra)
          ? facturaObj.ordenesCompra
          : [];
      const ocs = rootOcs
        ? recordsForInvoice(rootOcs, fItem, facturaObj, facturas.length)
        : nestedOcs;
      for (const ocItem of ocs) {
        const ocStr = getOcNumber(ocItem);
        if (ocStr) ordenesSet.add(ocStr);
        if (ocStr) invoiceOrderNumbers.add(ocStr);
      }

      const nestedPartidas = Array.isArray(fItem.partidas)
        ? fItem.partidas
        : Array.isArray(facturaObj.partidas)
          ? facturaObj.partidas
          : [];
      const fPartidas = rootPartidas
        ? recordsForInvoice(rootPartidas, fItem, facturaObj, facturas.length)
        : nestedPartidas;
      const analysisLines: InvoiceAnalysis['lines'] = [];
      for (const partida of fPartidas) {
        const p = asRecord(partida);
        const oc = normalizeOc(
          p.ordenCompra || p.numeroOrdenCompra || p.numeroOC ||
          p.orderNumber || p.oc ||
          (invoiceOrderNumbers.size === 1 ? [...invoiceOrderNumbers][0] : ''),
        );
        if (oc) ordenesSet.add(oc);
        if (oc) invoiceOrderNumbers.add(oc);
        const codigoXml = firstText(
          p.codigoXML, p.codigoXml, p.codigoXmlArticulo, p.codigoArticuloXml,
          p.codigoArticuloXML,
          p.codigo, p.sku, p.clave,
        );
        const codigoProveedorPdf = firstText(
          p.codigoProveedorPDF, p.codigoProveedorPdf, p.codigoPdfProveedor,
        );
        const codigoPdf = firstText(
          codigoProveedorPdf,
          p.codigoPDF, p.codigoPdf, p.codigoPdfArticulo, p.codigoArticuloPdf,
          p.codigoArticuloPDF,
          p.codigoIdentificadoPDF, p.codigoIdentificadoPdf,
        );
        const codigo = firstText(codigoXml, codigoPdf, p.codigo, p.sku, p.clave);
        const descripcionXml = firstText(
          p.descripcionXML, p.descripcionXml, p.descripcionXmlArticulo,
          p.descripcionArticuloXML,
        );
        const descripcionPdf = firstText(
          p.descripcionPDF, p.descripcionPdf, p.descripcionPdfArticulo,
          p.descripcionArticuloPDF,
        );
        const descripcion = firstText(
          p.descripcion, p.description, descripcionXml, descripcionPdf,
        );
        const unidadObj = asRecord(p.unidad);
        const unidad = firstText(
          typeof p.unidad === 'string' || typeof p.unidad === 'number' ? p.unidad : undefined,
          p.unit, unidadObj.nombre, unidadObj.descripcion, unidadObj.clave,
        );
        const claveUnidad = firstText(
          p.claveUnidad, p.unidadClave, p.unitKey, p.claveUnidadSat,
          unidadObj.clave, unidadObj.claveUnidad,
        );
        const numeroPartida = firstScalar(p.numeroPartida, p.partida, p.lineNumber);
        const itemArchivo = firstText(p.archivoPDF, p.archivo, archivoOrigen);
        const dedupKey = `${facturaUuid || facturaFolio || itemArchivo}::${oc}::${codigo}::${firstText(numeroPartida)}`;
        if (seenPartidas.has(dedupKey)) continue;
        seenPartidas.add(dedupKey);

        partidas.push({
          orderNumber: oc,
          codigo,
          descripcion,
          unidad,
          claveUnidad,
          cantidad: Number(p.cantidad ?? p.quantity ?? 0),
          valorUnitario:
            p.precioUnitario != null
              ? Number(p.precioUnitario)
              : p.valorUnitario != null
                ? Number(p.valorUnitario)
                : undefined,
          importe: p.importe != null ? Number(p.importe) : undefined,
          taxRate: readFiscalNumber(p.taxRate),
          taxAmount: readFiscalNumber(p.taxAmount),
          facturaUuid,
          facturaFolio,
          archivoOrigen: itemArchivo,
          numeroPartida: numeroPartida ?? undefined,
          codigoXml,
          codigoPdf,
          codigoProveedorPdf: codigoProveedorPdf || codigoPdf,
          descripcionXml,
          descripcionPdf,
        });
        analysisLines.push({
          orderNumber: oc,
          code: codigo,
          xmlCode: codigoXml,
          pdfCode: codigoPdf,
          description: descripcion,
          xmlDescription: descripcionXml,
          pdfDescription: descripcionPdf,
          quantity: rawDecimal(firstScalar(p.cantidad, p.quantity)),
          unit: unidad,
          unitPrice: rawDecimal(firstScalar(p.precioUnitario, p.valorUnitario, p.unitPrice)),
          amount: rawDecimal(firstScalar(p.importe, p.amount)),
          taxRate: readFiscalNumber(p.taxRate),
          taxAmount: readFiscalNumber(p.taxAmount),
          invoiceUuid: facturaUuid,
          invoiceNumber: facturaFolio,
          fileName: itemArchivo,
          lineNumber: numeroPartida ?? undefined,
          unitKey: claveUnidad,
        });
      }
      analyses.push({
        uuid: facturaUuid,
        number: facturaFolio,
        supplierRfc,
        supplierName,
        receiverRfc,
        orderNumbers: [...invoiceOrderNumbers],
        currency: firstText(
          facturaObj.moneda,
          facturaObj.Moneda,
          facturaObj.currency,
          fItem.moneda,
          fItem.Moneda,
          fItem.currency,
        ).trim().toUpperCase() || null,
        subtotal: rawDecimal(firstScalar(
          fItem.subtotal, facturaObj.subtotal, fItem.subTotal, facturaObj.subTotal,
        )),
        total: rawDecimal(firstScalar(
          fItem.total, facturaObj.total, fItem.importeTotal, facturaObj.importeTotal,
        )),
        lines: analysisLines,
      });
    }

    return {
      estadoGeneral,
      siguienteEtapa: firstText(record.siguienteEtapa),
      facturasCount: facturas.length,
      ordenesCompraSet: Array.from(ordenesSet),
      partidas,
      analyses,
      inconsistencias: [...new Set(inconsistencias.filter(Boolean))],
      inconsistenciasDetalle: [
        ...new Map(
          inconsistenciasDetalle.map(
            (detail) => [JSON.stringify(detail), detail] as const,
          ),
        ).values(),
      ],
      diagnosticoDocumentos,
      inconsistenciasDocumentos,
      duplicados,
      raw: record,
    };
  }
}


function readFiscalNumber(value: unknown): number | undefined {
  if (typeof value !== 'number' && typeof value !== 'string') {
    return undefined;
  }

  if (typeof value === 'string' && value.trim() === '') {
    return undefined;
  }

  const number = Number(value);

  return Number.isFinite(number) && number >= 0
    ? number
    : undefined;
}
