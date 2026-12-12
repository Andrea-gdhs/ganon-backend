import { XMLParser, XMLValidator } from 'fast-xml-parser';

export interface CfdiCurrencyIdentity {
  uuid: string;
  currency: string;
}

export function readCfdiCurrency(
  buffer: Buffer,
): CfdiCurrencyIdentity | null {
  try {
    if (
      !Buffer.isBuffer(buffer) ||
      !buffer.length ||
      buffer.length > 10 * 1024 * 1024
    ) {
      return null;
    }

    const xml = buffer.toString('utf8');

    if (/<!DOCTYPE|<!ENTITY|\u0000/i.test(xml)) {
      return null;
    }

    if (XMLValidator.validate(xml) !== true) {
      return null;
    }

    const parser = new XMLParser({
      ignoreAttributes: false,
      attributeNamePrefix: '@_',
      removeNSPrefix: true,
      parseAttributeValue: false,
      processEntities: false,
    });

    const parsed = parser.parse(xml);
    const comprobante = parsed?.Comprobante;

    if (!comprobante || Array.isArray(comprobante)) {
      return null;
    }

    const currency = String(
      comprobante['@_Moneda'] ?? '',
    ).trim().toUpperCase();

    const complemento = comprobante.Complemento;

    const complementos = Array.isArray(complemento)
      ? complemento
      : [complemento];

    const timbres = complementos
      .flatMap((item) => {
        const timbre = item?.TimbreFiscalDigital;
        return Array.isArray(timbre) ? timbre : [timbre];
      })
      .filter(Boolean);

    if (timbres.length !== 1) {
      return null;
    }

    const uuid = String(
      timbres[0]['@_UUID'] ?? '',
    ).trim().toUpperCase();

    if (
      !/^[A-F0-9]{8}-[A-F0-9]{4}-[A-F0-9]{4}-[A-F0-9]{4}-[A-F0-9]{12}$/.test(uuid) ||
      !/^[A-Z]{3}$/.test(currency)
    ) {
      return null;
    }

    return { uuid, currency };
  } catch {
    return null;
  }
}