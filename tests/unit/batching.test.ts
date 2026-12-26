import { describe, it, expect } from 'vitest';
import {
  evaluateRouteBatch,
  generateFeasibleSequences,
} from '../../src/modules/dispatch/batching.js';
import {
  classifySurgeLevel,
  computeAdaptiveRadiusMeters,
  computeZoneId,
} from '../../src/modules/dispatch/surge.js';

describe('Bonus 1 & 2 pure logic (route batching & surge)', () => {
  it('only generates feasible sequences where pickup precedes delivery', () => {
    const seqs = generateFeasibleSequences([
      {
        order_id: 'o1',
        status: 'READY',
        pickup: { lat: 17.385, lng: 78.4867 },
        delivery: { lat: 17.39, lng: 78.49 },
      },
      {
        order_id: 'o2',
        status: 'READY',
        pickup: { lat: 17.386, lng: 78.487 },
        delivery: { lat: 17.391, lng: 78.491 },
      },
    ]);

    expect(seqs.length).toBe(6); // 4! / (2! * 2!) = 6
    for (const seq of seqs) {
      for (const id of ['o1', 'o2']) {
        const pickIdx = seq.findIndex((s) => s.order_id === id && s.type === 'PICKUP');
        const delIdx = seq.findIndex((s) => s.order_id === id && s.type === 'DELIVERY');
        expect(pickIdx).toBeGreaterThanOrEqual(0);
        expect(delIdx).toBeGreaterThan(pickIdx);
      }
    }
  });

  it('accepts route-compatible orders and rejects incompatible high-detour orders', () => {
    const riderStart = { lat: 17.385, lng: 78.4867 };
    const policy = { maxBatchSize: 2, maxDetourPercent: 20, maxExtraMeters: 1500 };

    const compatible = evaluateRouteBatch(
      riderStart,
      [
        {
          order_id: 'o1',
          status: 'READY',
          pickup: { lat: 17.3855, lng: 78.487 },
          delivery: { lat: 17.395, lng: 78.495 },
        },
        {
          order_id: 'o2',
          status: 'READY',
          pickup: { lat: 17.3856, lng: 78.4871 },
          delivery: { lat: 17.3952, lng: 78.4952 },
        },
      ],
      policy,
    );
    expect(compatible.compatible).toBe(true);
    expect(compatible.sequence).toHaveLength(4);

    // Opposite direction far away -> incompatible
    const incompatible = evaluateRouteBatch(
      riderStart,
      [
        {
          order_id: 'o1',
          status: 'READY',
          pickup: { lat: 17.385, lng: 78.4867 },
          delivery: { lat: 17.45, lng: 78.4867 }, // ~7.2 km north
        },
        {
          order_id: 'o2',
          status: 'READY',
          pickup: { lat: 17.385, lng: 78.4867 },
          delivery: { lat: 17.32, lng: 78.4867 }, // ~7.2 km south
        },
      ],
      policy,
    );
    expect(incompatible.compatible).toBe(false);
    expect(incompatible.extra_distance_meters).toBeGreaterThan(1500);
  });

  it('computes deterministic zone IDs, surge levels, and bounded adaptive radius', () => {
    const z1 = computeZoneId(17.385, 78.4867, 0.02);
    const z2 = computeZoneId(17.386, 78.487, 0.02);
    expect(z1).toBe(z2);

    expect(classifySurgeLevel(0.5, 1.5)).toBe('NORMAL');
    expect(classifySurgeLevel(1.0, 1.5)).toBe('ELEVATED');
    expect(classifySurgeLevel(2.0, 1.5)).toBe('HIGH');

    expect(computeAdaptiveRadiusMeters(5000, 10000, 1, 'NORMAL')).toBe(5000);
    expect(computeAdaptiveRadiusMeters(5000, 10000, 2, 'HIGH')).toBe(10000);
    expect(computeAdaptiveRadiusMeters(8000, 10000, 2, 'HIGH')).toBe(10000); // Bounded!
  });
});
