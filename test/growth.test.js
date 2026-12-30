import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import {
  dateToWeek, weekToDate, fmtDateLocal, fmtAge, fmtAgeShort,
  maturity, maturityFast, maturitySlow, refAdultWeight, fitShape, fitDog,
  bandSpread, buildBand, interpBand, makeXS, makeYS, toD, bandPath,
  lastWith, fitDogs, computeYDomain,
  trendLinePath, layoutRightLabels, snapTooltip, MIN_LABEL_GAP,
  parseWeight, weekAccepted, BIRTH,
  parseEntryForm, rollDate, msUntilNextMidnight, parseStoredEntries, parseColorPref,
  chartEndWeek, xTicksFor, viewRange, X_TICKS_ALL,
  MATURITY_K, MATURITY_T0, HALF_GROWN_W, X_ABS_MAX, PL, CW, PT, CH, SEED_ACTUAL,
} from '../src/growth.js';

const pts = (rows) => rows.map(([t, w]) => ({ t, w }));
const LUKE = pts([[9.71, 15], [10, 17.3], [10.57, 18.4], [12, 21.4], [14, 24.4], [16, 28]]);

describe('date helpers', () => {
  it('dateToWeek and weekToDate round-trip', () => {
    expect(dateToWeek(weekToDate(10))).toBe(10);
    expect(dateToWeek(new Date(2026, 1, 16))).toBe(0);
    expect(dateToWeek(new Date(2026, 1, 23))).toBe(1);
  });
  it('formats local dates with zero padding', () => {
    expect(fmtDateLocal(new Date(2026, 0, 5))).toBe('2026-01-05');
  });
  it('formats ages', () => {
    expect(fmtAge(0)).toBe('0 days');
    expect(fmtAge(1)).toBe('1 week');
    expect(fmtAge(10)).toBe('2 months, 1 week, 3 days');
    expect(fmtAgeShort(10)).toBe('2mo 1w 3d');
    expect(fmtAgeShort(0)).toBe('0d');
  });
});

describe('maturity curve', () => {
  it('is increasing and bounded in (0, 1)', () => {
    let prev = 0;
    for (let t = 4; t <= 80; t += 4) {
      const m = maturity(t);
      expect(m).toBeGreaterThan(prev);
      expect(m).toBeLessThan(1);
      prev = m;
    }
  });
  it('matches its calibration milestones (~50% at 16w, ~75% at 26w)', () => {
    expect(maturity(16)).toBeCloseTo(0.5, 1);
    expect(maturity(26)).toBeCloseTo(0.75, 1);
    expect(maturity(HALF_GROWN_W)).toBeCloseTo(0.5, 6);
  });
  it('fast/slow variants bracket the reference', () => {
    expect(maturityFast(20)).toBeGreaterThan(maturity(20));
    expect(maturitySlow(20)).toBeLessThan(maturity(20));
    expect(maturityFast(500)).toBeLessThanOrEqual(0.99);
  });
  it('exposes the calibrated constants', () => {
    expect(MATURITY_K).toBeGreaterThan(0);
    expect(MATURITY_T0).toBeGreaterThan(0);
  });
});

describe('refAdultWeight', () => {
  it('returns null for no points', () => {
    expect(refAdultWeight([])).toBeNull();
  });
  it('recovers the adult weight of a dog that follows the reference curve', () => {
    const A = 50;
    const onCurve = pts([10, 14, 18, 22].map((t) => [t, A * maturity(t)]));
    expect(refAdultWeight(onCurve)).toBeCloseTo(A, 6);
  });
});

describe('fitShape', () => {
  it('falls back to the reference shape with fewer than two valid points', () => {
    expect(fitShape(pts([[10, 15]]), 50)).toEqual({ k: MATURITY_K, t0: MATURITY_T0 });
    expect(fitShape(pts([[10, 60], [12, 70]]), 50)).toEqual({ k: MATURITY_K, t0: MATURITY_T0 });
  });
  it('recovers k and t0 from noise-free Gompertz data', () => {
    const A = 50, k = 0.09, t0 = 12;
    const data = pts([8, 10, 14, 18, 24].map((t) => [t, A * Math.exp(-Math.exp(-k * (t - t0)))]));
    const fit = fitShape(data, A);
    expect(fit.k).toBeCloseTo(k, 6);
    expect(fit.t0).toBeCloseTo(t0, 6);
  });
  it('clamps k to the plausible range', () => {
    const steep = pts([[10, 5], [10.5, 45]]);
    expect(fitShape(steep, 50).k).toBeLessThanOrEqual(0.15);
  });
  it('uses the reference when all points share one week', () => {
    expect(fitShape(pts([[10, 15], [10, 16]]), 50)).toEqual({ k: MATURITY_K, t0: MATURITY_T0 });
  });
});

describe('bandSpread', () => {
  it('is capped at 28% and shrinks as the dog matures', () => {
    expect(bandSpread(0.1)).toBe(0.28);
    expect(bandSpread(0.9)).toBeLessThan(bandSpread(0.5));
    expect(bandSpread(1)).toBeCloseTo(0.04, 10);
  });
});

describe('fitDog', () => {
  it('returns null with no data', () => {
    expect(fitDog([])).toBeNull();
  });
  it('produces a growing curve that passes near the data', () => {
    const fit = fitDog(LUKE);
    expect(fit.fn(20)).toBeGreaterThan(fit.fn(10));
    expect(fit.fn(100)).toBeLessThan(fit.A * 1.0001);
    expect(Math.abs(fit.fn(16) - 28)).toBeLessThan(4);
  });
  it('keeps the band around A and above the dog\'s current weight', () => {
    const fit = fitDog(LUKE);
    expect(fit.lo).toBeLessThanOrEqual(fit.A);
    expect(fit.hi).toBeGreaterThanOrEqual(fit.A);
    expect(fit.lo).toBeGreaterThanOrEqual(28);
    expect(fit.tLast).toBe(16);
  });
  it('works with a single measurement', () => {
    const fit = fitDog(pts([[10, 15]]));
    expect(Number.isFinite(fit.A)).toBe(true);
    expect(fit.lo).toBeLessThan(fit.hi);
  });
  it('is stable: one noisy weigh-in does not swing A wildly', () => {
    const a = fitDog(LUKE).A;
    const b = fitDog([...LUKE, { t: 17, w: 31 }]).A;
    expect(Math.abs(b - a) / a).toBeLessThan(0.15);
  });
});

describe('buildBand', () => {
  const fit = fitDog(LUKE);
  const { high, low } = buildBand(fit);
  it('spans from week 8 to the chart edge, sorted, including the latest week', () => {
    expect(high[0].w).toBe(8);
    expect(high.at(-1).w).toBe(X_ABS_MAX);
    expect(high.map((p) => p.w)).toContain(fit.tLast);
    expect(high.map((p) => p.w)).toEqual([...high.map((p) => p.w)].sort((a, b) => a - b));
  });
  it('never inverts and is pinned to the trend up to the latest weigh-in', () => {
    high.forEach((p, i) => expect(p.v).toBeGreaterThanOrEqual(low[i].v));
    for (const p of high.filter((q) => q.w <= fit.tLast)) {
      expect(p.v).toBeCloseTo(fit.fn(p.w), 8);
    }
  });
  it('lands on the projected adult range at the right edge', () => {
    expect(high.at(-1).v).toBeGreaterThan(low.at(-1).v);
    expect(high.at(-1).v).toBeLessThanOrEqual(fit.hi + 1e-9);
    expect(low.at(-1).v).toBeGreaterThanOrEqual(fit.lo - 1e-9);
  });
});

describe('interpBand', () => {
  const arr = [{ w: 0, v: 0 }, { w: 10, v: 100 }, { w: 20, v: 100 }];
  it('interpolates linearly and clamps outside', () => {
    expect(interpBand(arr, 5)).toBe(50);
    expect(interpBand(arr, 15)).toBe(100);
    expect(interpBand(arr, -3)).toBe(0);
    expect(interpBand(arr, 99)).toBe(100);
  });
});

describe('scales and paths', () => {
  it('maps the view range onto the plot area', () => {
    const xS = makeXS(0, 52);
    expect(xS(0)).toBe(PL);
    expect(xS(52)).toBe(PL + CW);
    const yS = makeYS(0, 100);
    expect(yS(0)).toBe(PT + CH);
    expect(yS(100)).toBe(PT);
  });
  it('builds svg paths', () => {
    const xS = (w) => w, yS = (v) => v;
    expect(toD([{ w: 1, v: 2 }, { w: 3, v: 4 }], xS, yS)).toBe('M1.0,2.0 L3.0,4.0');
    const hi = [{ w: 0, v: 10 }, { w: 1, v: 12 }];
    const lo = [{ w: 0, v: 5 }, { w: 1, v: 6 }];
    expect(bandPath(lo, hi, xS, yS)).toBe('M0.0,10.0 L1.0,12.0 L1.0,6.0 L0.0,5.0 Z');
  });
});

describe('lastWith', () => {
  const rows = [{ week: 1, luke: 5 }, { week: 2, leia: 4 }, { week: 3, luke: 9 }];
  it('finds the latest row with a value for that dog', () => {
    expect(lastWith(rows, 'luke').week).toBe(3);
    expect(lastWith(rows, 'leia').week).toBe(2);
    expect(lastWith([], 'luke')).toBeNull();
    expect(lastWith([{ week: 1, luke: 5 }], 'leia')).toBeNull();
  });
});

describe('fitDogs / computeYDomain', () => {
  const entries = [
    { week: 10, luke: 17.3, leia: 11.8 },
    { week: 12, luke: 21.4 },
    { week: 14, leia: 17.2 },
  ];
  it('fits each dog from only its own rows', () => {
    const fits = fitDogs(entries);
    expect(fits.luke.tLast).toBe(12);
    expect(fits.leia.tLast).toBe(14);
    expect(fitDogs([{ week: 5, luke: 8 }]).leia).toBeNull();
    expect(fitDogs([])).toEqual({ luke: null, leia: null });
  });
  it('defaults to 0–72 with nothing to show', () => {
    const none = { luke: null, leia: null };
    expect(computeYDomain([], none, none, 0, 52)).toEqual({ domainMin: 0, domainMax: 72 });
  });
  it('returns 5-lb aligned bounds that contain the data and the band', () => {
    const fits = fitDogs(entries);
    const bands = { luke: buildBand(fits.luke), leia: buildBand(fits.leia) };
    const { domainMin, domainMax } = computeYDomain(entries, fits, bands, 0, 52);
    expect(domainMin % 5).toBe(0);
    expect(domainMax % 5).toBe(0);
    expect(domainMin).toBeGreaterThanOrEqual(0);
    expect(domainMax).toBeGreaterThanOrEqual(fits.luke.hi);
    expect(domainMin).toBeLessThanOrEqual(11.8);
  });
  it('zooming in shrinks the domain to the visible window', () => {
    const fits = fitDogs(entries);
    const bands = { luke: buildBand(fits.luke), leia: buildBand(fits.leia) };
    const wide = computeYDomain(entries, fits, bands, 0, 52);
    const narrow = computeYDomain(entries, fits, bands, 9, 15);
    expect(narrow.domainMax).toBeLessThan(wide.domainMax);
  });
});

describe('seed data', () => {
  it('is sorted by week and positive', () => {
    const weeks = SEED_ACTUAL.map((e) => e.week);
    expect(weeks).toEqual([...weeks].sort((a, b) => a - b));
    SEED_ACTUAL.forEach((e) => { expect(e.luke).toBeGreaterThan(0); expect(e.leia).toBeGreaterThan(0); });
  });
});

describe('chart path / label / tooltip helpers', () => {
  const xS = (w) => w * 10;
  const yS = (v) => 100 - v;

  describe('trendLinePath', () => {
    it('returns "" for a null fit', () => {
      expect(trendLinePath(null, 0, 10, xS, yS)).toBe('');
    });
    it('returns 81 points by default', () => {
      const path = trendLinePath({ fn: (w) => w }, 0, 10, xS, yS);
      expect(path.split(' ')).toHaveLength(81);
      expect(path.startsWith('M')).toBe(true);
    });
  });

  describe('layoutRightLabels', () => {
    const fits = {
      luke: { hi: 40, lo: 30, A: 35 },
      leia: { hi: 39, lo: 31, A: 35.5 },
    };
    it('sorts ascending with no two labels closer than MIN_LABEL_GAP', () => {
      const labels = layoutRightLabels(fits, yS, { luke: 'L1', leia: 'L2' });
      expect(labels).toHaveLength(6);
      for (let i = 1; i < labels.length; i++) {
        expect(labels[i].y - labels[i - 1].y).toBeGreaterThanOrEqual(MIN_LABEL_GAP);
      }
      expect(labels.map((l) => l.text)).toContain('~35');
    });
    it('skips dogs without a fit', () => {
      expect(layoutRightLabels({ luke: null, leia: null }, yS, {})).toEqual([]);
    });
  });

  describe('snapTooltip', () => {
    const fits = { luke: { fn: (w) => 2 * w }, leia: null };
    const rows = [{ week: 5, luke: 11, leia: 12 }];
    it('snaps to a row within 16px', () => {
      const tip = snapTooltip(rows, fits, 5.1, 55, 0, 10, xS);
      expect(tip).toEqual({ week: 5, luke: 11, lukeIsActual: true, leia: 12, leiaIsActual: true });
    });
    it('falls back to fit.fn when no row is close', () => {
      const tip = snapTooltip(rows, fits, 8, 80, 0, 10, xS);
      expect(tip).toEqual({ week: 8, luke: 16, lukeIsActual: false, leia: null, leiaIsActual: false });
    });
    it('returns null with no fit and no row', () => {
      expect(snapTooltip(rows, { luke: null, leia: null }, 8, 80, 0, 10, xS)).toBeNull();
    });
  });
});

// ── Bug scan #105: boundary probes ──────────────────────────────────────────
describe('bug scan: dates and DST', () => {
  it('form dates (noon) map back to the same calendar day across the year', () => {
    for (let i = 0; i < 400; i++) {
      const d = new Date(2026, 0, 1 + i, 12, 0, 0);
      expect(fmtDateLocal(weekToDate(dateToWeek(d)))).toBe(fmtDateLocal(d));
    }
  });
  it('weekToDate of a stored week is not shifted by a DST hour', () => {
    const w = dateToWeek(new Date(2026, 5, 1, 12));
    expect(weekToDate(w).getDate()).toBe(1);
  });
  it('fmtAge / fmtAgeShort at boundaries', () => {
    expect(fmtAge(0)).toBe('0 days');
    expect(fmtAgeShort(0)).toBe('0d');
    expect(fmtAge(1)).toBe('1 week');
    expect(fmtAge(0.14)).toBe('1 day');
    expect(fmtAgeShort(30 / 7)).toBe('1mo');
    expect(fmtAge(365 / 7)).toBe('12 months, 5 days');
    expect(fmtAgeShort(52)).not.toMatch(/NaN/);
  });
  it('fmtAge / fmtAgeShort never emit NaN/negative text for negative weeks', () => {
    for (const w of [-0.5, -1, -5]) {
      expect(fmtAge(w)).not.toMatch(/NaN|-/);
      expect(fmtAgeShort(w)).not.toMatch(/NaN|-/);
    }
  });
});

describe('bug scan: degenerate scales', () => {
  it('makeYS / makeXS with equal bounds stay finite', () => {
    expect(Number.isFinite(makeYS(10, 10)(10))).toBe(true);
    expect(Number.isFinite(makeXS(5, 5)(5))).toBe(true);
    expect(toD([{ w: 1, v: 2 }], makeXS(1, 1), makeYS(2, 2))).not.toMatch(/NaN|Infinity/);
  });
});

describe('bug scan: fitting edge cases', () => {
  it('refAdultWeight with no points is null', () => {
    expect(refAdultWeight([])).toBeNull();
  });
  it('fitDog([]) is null; fitDogs([]) has no fits', () => {
    expect(fitDog([])).toBeNull();
    expect(fitDogs([])).toEqual({ luke: null, leia: null });
  });
  it('fitDog with one point or all points at one week is finite', () => {
    for (const p of [pts([[12, 20]]), pts([[12, 20], [12, 20.5], [12, 19]])]) {
      const f = fitDog(p);
      expect(Number.isFinite(f.A) && Number.isFinite(f.k) && Number.isFinite(f.lo) && Number.isFinite(f.hi)).toBe(true);
      expect(f.lo).toBeLessThanOrEqual(f.hi);
      expect(Number.isFinite(f.fn(30))).toBe(true);
    }
  });
  it('fitDogs with only one dog present', () => {
    const f = fitDogs([{ week: 10, luke: 17 }, { week: 12, luke: 21 }]);
    expect(f.luke).not.toBeNull();
    expect(f.leia).toBeNull();
    const g = fitDogs([{ week: 10, leia: 12 }]);
    expect(g.luke).toBeNull();
    expect(g.leia).not.toBeNull();
  });
  it('fitDog with a zero weight stays finite', () => {
    const f = fitDog(pts([[10, 0], [12, 0]]));
    expect(Number.isFinite(f.A)).toBe(true);
    expect(Number.isFinite(f.fn(20))).toBe(true);
  });
});

describe('bug scan: computeYDomain / band / lookups', () => {
  const noBands = { luke: null, leia: null };
  it('computeYDomain with no data returns a default domain', () => {
    expect(computeYDomain([], { luke: null, leia: null }, noBands, 0, 52)).toEqual({ domainMin: 0, domainMax: 72 });
  });
  it('computeYDomain with a single weight is a non-degenerate finite domain', () => {
    const d = computeYDomain([{ week: 10, luke: 17 }], { luke: null, leia: null }, noBands, 0, 52);
    expect(d.domainMax).toBeGreaterThan(d.domainMin);
    expect(Number.isFinite(d.domainMin) && Number.isFinite(d.domainMax)).toBe(true);
  });
  it('computeYDomain with a single weight and a zero-width view is non-degenerate', () => {
    const d = computeYDomain([{ week: 10, luke: 17 }], { luke: null, leia: null }, noBands, 10, 10);
    expect(d.domainMax).toBeGreaterThan(d.domainMin);
  });
  it('computeYDomain with a fit and a single weight is finite', () => {
    const fits = fitDogs([{ week: 10, luke: 17 }]);
    const bands = { luke: buildBand(fits.luke), leia: null };
    const d = computeYDomain([{ week: 10, luke: 17 }], fits, bands, 0, 52);
    expect(d.domainMax).toBeGreaterThan(d.domainMin);
    expect(Number.isFinite(d.domainMin)).toBe(true);
  });
  it('interpBand before/after range and on an empty array', () => {
    const arr = [{ w: 10, v: 1 }, { w: 20, v: 3 }];
    expect(interpBand(arr, 0)).toBe(1);
    expect(interpBand(arr, 99)).toBe(3);
    expect(interpBand(arr, 15)).toBe(2);
    expect(() => interpBand([], 5)).not.toThrow();
    expect(Number.isNaN(interpBand([], 5))).toBe(true);
  });
  it('lastWith with no matching rows is null', () => {
    expect(lastWith([], 'luke')).toBeNull();
    expect(lastWith([{ week: 1, leia: 3 }], 'luke')).toBeNull();
    expect(lastWith([{ week: 1, luke: 0 }], 'luke')).toEqual({ week: 1, luke: 0 });
  });
  it('snapTooltip with empty input and no fits is null', () => {
    expect(snapTooltip([], { luke: null, leia: null }, 10, 100, 0, 52, makeXS(0, 52))).toBeNull();
  });
  it('layoutRightLabels with no fits is empty', () => {
    expect(layoutRightLabels({ luke: null, leia: null }, makeYS(0, 72), { luke: 'a', leia: 'b' })).toEqual([]);
  });
});

describe('bug scan: entry parsing', () => {
  it('accepts plain decimals and rounds to 0.1', () => {
    expect(parseWeight('12')).toBe(12);
    expect(parseWeight(' 12.54 ')).toBe(12.5);
    expect(parseWeight('.5')).toBe(0.5);
    expect(parseWeight('400')).toBe(400);
  });
  it('rejects partial numbers, comma decimals, empty, zero, negative, >400', () => {
    for (const s of ['12abc', '1,5', '', '  ', '0', '0.04', '-3', '400.1', '1e2', 'NaN', 'Infinity', '1.2.3', null, undefined])
      expect(parseWeight(s)).toBeNull();
  });
  it('weekAccepted mirrors the Worker range (dates before birth are refused)', () => {
    expect(weekAccepted(dateToWeek(new Date(2026, 1, 15, 12)))).toBe(false);
    expect(weekAccepted(dateToWeek(new Date(BIRTH.getFullYear(), 1, 16, 12)))).toBe(true);
    expect(weekAccepted(521)).toBe(false);
    expect(weekAccepted(NaN)).toBe(false);
  });
  it('fmtAge clamps negative weeks to 0 instead of wrapping around', () => {
    expect(fmtAge(-0.5)).toBe('0 days');
    expect(fmtAgeShort(-0.5)).toBe('0d');
  });
});

// ── Bug scan #130: past the first birthday, and same-week rows ──────────────
describe('bug scan: chart end past week 52', () => {
  it('chartEndWeek stays 52 up to week 52, then grows by 13 weeks', () => {
    expect(chartEndWeek([])).toBe(52);
    for (const [week, end] of [[51.9, 52], [52, 52], [52.01, 65], [65, 65], [65.01, 78]]) {
      expect(chartEndWeek([{ week, luke: 40 }])).toBe(end);
    }
    expect(chartEndWeek([{ week: 66, luke: 40 }, { week: 10, leia: 12 }])).toBe(78);
  });
  it('xTicksFor keeps the original ticks and adds at most 20 in total', () => {
    expect(xTicksFor(52)).toEqual(X_TICKS_ALL);
    for (let end = 53; end <= 520; end++) {
      const ticks = xTicksFor(end);
      expect(ticks.slice(0, X_TICKS_ALL.length)).toEqual(X_TICKS_ALL);
      expect(ticks.at(-1)).toBe(end);
      expect(ticks.length).toBeLessThanOrEqual(20);
      ticks.slice(1).forEach((t, i) => expect(t).toBeGreaterThan(ticks[i]));
    }
  });
  it('buildBand reaches a later end week with finite, non-inverted values', () => {
    const fit = fitDog(pts([[20, 30], [30, 42], [40, 48], [54, 51]]));
    const { high, low } = buildBand(fit, 65);
    expect(high.at(-1).w).toBe(65);
    expect(low.at(-1).w).toBe(65);
    expect(high.map((p) => p.w)).toContain(54);
    high.forEach((p, i) => {
      expect(Number.isFinite(p.v) && Number.isFinite(low[i].v)).toBe(true);
      expect(low[i].v).toBeLessThanOrEqual(p.v);
    });
  });
  it('viewRange follows the chart end until the user picks a value', () => {
    expect(viewRange(0, null, 52)).toEqual({ viewMin: 0, viewMax: 52 });
    expect(viewRange(0, null, 65)).toEqual({ viewMin: 0, viewMax: 65 });
    expect(viewRange(10, 30, 65)).toEqual({ viewMin: 10, viewMax: 30 });
  });
  it('viewRange keeps Start below End when the chart shrinks', () => {
    expect(viewRange(60, null, 52)).toEqual({ viewMin: 51, viewMax: 52 });
    expect(viewRange(55, 60, 52)).toEqual({ viewMin: 51, viewMax: 52 });
  });
});

describe('bug scan: tooltip with same-week rows', () => {
  const fits = { luke: { fn: () => 99 }, leia: { fn: () => 99 } };
  const xS = makeXS(0, 52);
  const rows = [{ week: 20, luke: 30 }, { week: 20, leia: 20 }];
  it('marks both measured weights as actual in either row order', () => {
    for (const r of [rows, [...rows].reverse()]) {
      expect(snapTooltip(r, fits, 20, xS(20), 0, 52, xS)).toEqual(
        { week: 20, luke: 30, lukeIsActual: true, leia: 20, leiaIsActual: true },
      );
    }
  });
  it('uses the last row when a dog has several values that week', () => {
    const tip = snapTooltip([...rows, { week: 20, luke: 31 }], fits, 20, xS(20), 0, 52, xS);
    expect(tip.luke).toBe(31);
    expect(tip.leia).toBe(20);
  });
});

// ── Bug scan #129: entry form, date rollover, storage parsing ───────────────
describe('parseEntryForm', () => {
  const today = '2026-06-01';
  const expectedWeek = dateToWeek(new Date(2026, 5, 1, 12, 0, 0));

  it('rejects entry when one weight is invalid beside a valid weight', () => {
    expect(parseEntryForm({ dateStr: today, lukeStr: '500', leiaStr: '30', today })).toBeNull();
    expect(parseEntryForm({ dateStr: today, lukeStr: '30', leiaStr: 'abc', today })).toBeNull();
    expect(parseEntryForm({ dateStr: today, lukeStr: '0', leiaStr: '30', today })).toBeNull();
    expect(parseEntryForm({ dateStr: today, lukeStr: '30..5', leiaStr: '30', today })).toBeNull();
    expect(parseEntryForm({ dateStr: today, lukeStr: '30', leiaStr: '30..5', today })).toBeNull();
  });

  it('omits an empty weight field and requires at least one weight', () => {
    expect(parseEntryForm({ dateStr: today, lukeStr: '', leiaStr: '30', today })).toEqual({
      week: expectedWeek,
      leia: 30,
    });
    expect(parseEntryForm({ dateStr: today, lukeStr: '25.54', leiaStr: '  ', today })).toEqual({
      week: expectedWeek,
      luke: 25.5,
    });
    expect(parseEntryForm({ dateStr: today, lukeStr: '', leiaStr: '', today })).toBeNull();
    expect(parseEntryForm({ dateStr: today, lukeStr: '  ', leiaStr: '  ', today })).toBeNull();
  });

  it('accepts both weights when both are valid', () => {
    expect(parseEntryForm({ dateStr: today, lukeStr: '25', leiaStr: '20', today })).toEqual({
      week: expectedWeek,
      luke: 25,
      leia: 20,
    });
  });

  it('accepts today, refuses tomorrow, and refuses dates before birth', () => {
    expect(parseEntryForm({ dateStr: '2026-06-01', lukeStr: '25', leiaStr: '', today })).not.toBeNull();
    expect(parseEntryForm({ dateStr: '2026-06-02', lukeStr: '25', leiaStr: '', today })).toBeNull();
    expect(parseEntryForm({ dateStr: '2026-02-15', lukeStr: '25', leiaStr: '', today })).toBeNull();
    expect(parseEntryForm({ dateStr: '2026-02-16', lukeStr: '25', leiaStr: '', today })).not.toBeNull();
  });

  it('refuses malformed or nonexistent calendar dates', () => {
    expect(parseEntryForm({ dateStr: '', lukeStr: '25', leiaStr: '', today })).toBeNull();
    expect(parseEntryForm({ dateStr: '2026-02-30', lukeStr: '25', leiaStr: '', today })).toBeNull();
    expect(parseEntryForm({ dateStr: 'not-a-date', lukeStr: '25', leiaStr: '', today })).toBeNull();
  });
});

describe('rollDate', () => {
  it('moves an untouched default date to the new day', () => {
    expect(rollDate('2026-06-01', '2026-06-01', '2026-06-02')).toBe('2026-06-02');
  });

  it('keeps a user-picked date', () => {
    expect(rollDate('2026-05-28', '2026-06-01', '2026-06-02')).toBe('2026-05-28');
  });
});

describe('msUntilNextMidnight', () => {
  const lands = (now, expected) => {
    const ms = msUntilNextMidnight(now);
    expect(ms).toBeGreaterThan(0);
    expect(fmtDateLocal(new Date(now.getTime() + ms))).toBe(expected);
    return ms;
  };

  it('mid-day', () => {
    const ms = lands(new Date(2026, 5, 1, 12, 0, 0, 0), '2026-06-02');
    expect(ms).toBeGreaterThanOrEqual(12 * 3600_000);
    expect(ms).toBeLessThan(12 * 3600_000 + 5000);
  });

  it('just before midnight', () => {
    expect(lands(new Date(2026, 5, 1, 23, 59, 59, 999), '2026-06-02')).toBeLessThan(5000);
  });

  it('exact midnight waits for the following one', () => {
    expect(lands(new Date(2026, 5, 1), '2026-06-02')).toBeGreaterThanOrEqual(24 * 3600_000);
  });

  it('month and year rollover', () => {
    lands(new Date(2026, 5, 30, 18), '2026-07-01');
    lands(new Date(2026, 11, 31, 18), '2027-01-01');
  });
});

describe('parseStoredEntries', () => {
  it('returns null for null, non-JSON, non-arrays, and arrays with no valid rows', () => {
    expect(parseStoredEntries(null)).toBeNull();
    expect(parseStoredEntries(undefined)).toBeNull();
    expect(parseStoredEntries('not json')).toBeNull();
    expect(parseStoredEntries('{}')).toBeNull();
    expect(parseStoredEntries('[null]')).toBeNull();
    expect(parseStoredEntries('[{"week":-1,"luke":10}]')).toBeNull();
    expect(parseStoredEntries('[{"week":10,"luke":500}]')).toBeNull();
    expect(parseStoredEntries('[{"week":10,"luke":"15"}]')).toBeNull();
  });

  it('returns [] for a stored empty array', () => {
    expect(parseStoredEntries('[]')).toEqual([]);
  });

  it('keeps only valid rows from a mixed array', () => {
    const raw = JSON.stringify([
      null,
      { week: 10, luke: 17.3, leia: 11.8 },
      { week: -2, luke: 10 },
      { week: 12, luke: 21.4, leia: null },
      { week: 13, luke: 0 },
      { week: 14, leia: 15.2 },
      { week: 600, luke: 20 },
    ]);
    expect(parseStoredEntries(raw)).toEqual([
      { week: 10, luke: 17.3, leia: 11.8 },
      { week: 12, luke: 21.4, leia: null },
      { week: 14, leia: 15.2 },
    ]);
  });
});

describe('parseColorPref', () => {
  it('returns valid preferences and defaults unknown or missing values to auto', () => {
    expect(parseColorPref('auto')).toBe('auto');
    expect(parseColorPref('light')).toBe('light');
    expect(parseColorPref('dark')).toBe('dark');
    expect(parseColorPref('sepia')).toBe('auto');
    expect(parseColorPref('')).toBe('auto');
    expect(parseColorPref(null)).toBe('auto');
    expect(parseColorPref(undefined)).toBe('auto');
  });
});

describe('weight input markup in GrowthChart.jsx', () => {
  const srcPath = resolve(dirname(fileURLToPath(import.meta.url)), '../src/GrowthChart.jsx');
  const src = readFileSync(srcPath, 'utf8');

  it('uses type="text" with inputMode="decimal" and no type="number" or step= for Luke and Leia weight inputs', () => {
    for (const label of ['Luke weight in pounds', 'Leia weight in pounds']) {
      const match = src.match(new RegExp(`<input\\b(?:(?!<input\\b)[\\s\\S])*?aria-label="${label}"[\\s\\S]*?\\/>`));
      expect(match, `missing input with aria-label="${label}"`).not.toBeNull();
      const inputBlock = match[0];
      expect(inputBlock).toContain('type="text"');
      expect(inputBlock).toContain('inputMode="decimal"');
      expect(inputBlock).not.toContain('type="number"');
      expect(inputBlock).not.toMatch(/\bstep=/);
    }
  });
});
