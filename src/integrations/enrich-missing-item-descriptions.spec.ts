import { jest } from '@jest/globals';
import {
  buildHistoryByItemCode,
  normalizeItemCode,
  resolveConsensusDescription,
  runEnrichMissingItemDescriptions,
} from '../../scripts/enrich-missing-item-descriptions.mjs';

describe('enrich-missing-item-descriptions', () => {
  it('resolves consensus description for CP : CP25AN across compatible wording variants', () => {
    const res = resolveConsensusDescription([
      'cinta palmita, composición: 100% algodón, color: crudo, ancho cinta: 25 mm, presentación: rollo con 50 metros.',
      'nombre comercial: cinta palmita, composición: 100% algodón, color: natural, ancho cinta: 25 mm, número de hilos urdimbre: 70, número de hilos trama por cm: 22., presentación: rollo con 50 metros.',
    ]);
    expect(res.status).toBe('recoverable');
    expect(res.description).toContain('25 mm');
    expect(res.description).toContain('rollo con 50 metros');
  });

  it('rejects ambiguous descriptions with contradicting dimensions or colors', () => {
    const dimConflict = resolveConsensusDescription([
      'cinta palmita color blanco ancho 19 mm',
      'cinta palmita color blanco ancho 25 mm',
    ]);
    expect(dimConflict.status).toBe('ambiguous');

    const colorConflict = resolveConsensusDescription([
      'cinta palmita color blanco ancho 19 mm',
      'cinta palmita color negro ancho 19 mm',
    ]);
    expect(colorConflict.status).toBe('ambiguous');
  });

  it('does not cross-contaminate different item codes', () => {
    const map = buildHistoryByItemCode([
      { Artículo: 'CP : CP19BN', Descripción: 'cinta palmita blanco 19 mm' },
    ]);
    expect(map.get(normalizeItemCode('CP : CP25AN'))).toBeUndefined();
    expect(map.get(normalizeItemCode('CP : CP19BN'))?.status).toBe('recoverable');
  });

  it('does not modify database in dry-run mode (default)', async () => {
    const queries: string[] = [];
    const mockClient = {
      query: jest.fn(async (sql: string) => {
        queries.push(sql);
        if (sql.includes('FROM purchase_order_lines pol')) {
          return {
            rows: [
              {
                line_id: 'line-1',
                order_number: 'OCGDH34319',
                supplier_name: 'FLEXICO',
                item_name: 'CP : CP25AN',
                current_description: '',
              },
            ],
          };
        }
        return { rows: [], rowCount: 0 };
      }),
    };

    const report = await runEnrichMissingItemDescriptions({
      apply: false,
      client: mockClient as any,
    });

    expect(report.mode).toBe('dry-run');
    expect(report.updatedCount).toBe(0);
    expect(queries.some((q) => q.includes('UPDATE purchase_order_lines'))).toBe(false);
    expect(report.proposals[0].status).toBe('recoverable');
  });

  it('marks item as ambiguous when roll presentation meters conflict (50 vs 100 metros)', () => {
    const res = resolveConsensusDescription([
      'cinta palmita color blanco ancho 19 mm presentacion rollo con 50 metros',
      'cinta palmita color blanco ancho 19 mm presentacion rollo de 100 m',
    ]);
    expect(res.status).toBe('ambiguous');
    expect(res.reason).toContain('presentación');
  });

  it('marks item as ambiguous when PostgreSQL unit conflicts with historical unit', async () => {
    const mockClient = {
      query: jest.fn(async () => ({
        rows: [
          {
            line_id: 'line-unit-1',
            order_number: 'OCGDH34319',
            supplier_name: 'FLEXICO',
            item_name: 'CP : CP25AN',
            current_unit: 'PZA',
            current_description: '',
          },
        ],
      })),
    };

    const report = await runEnrichMissingItemDescriptions({
      apply: false,
      client: mockClient as any,
    });

    expect(report.proposals[0].status).toBe('ambiguous');
    expect(report.proposals[0].reason).toContain('Contradicción de unidad');
  });
});
