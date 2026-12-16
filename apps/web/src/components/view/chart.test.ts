import { expect, test } from "vite-plus/test";
import { niceTicks, scaleFor } from "./chart.tsx";

const VALUE_ABS = 1e15;
const VALUE_MIN = 1e-6;
test("ticks step by 1, 2 or 5 and cover the data; amounts read in 萬 or 億", () => {
  expect(niceTicks(-6.7e10, 6.2e10)).toEqual([
    -8e10, -6e10, -4e10, -2e10, 0, 2e10, 4e10, 6e10, 8e10,
  ]);
  expect(niceTicks(0, 7)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
  expect(niceTicks(0, 9)).toEqual([0, 2, 4, 6, 8, 10]);
  expect(niceTicks(5, 5)).toEqual(
    [4.4, 4.6, 4.8, 5, 5.2, 5.4, 5.6].map((v) => expect.closeTo(v, 9)),
  );
  expect(scaleFor([0, 2e10])).toEqual({ div: 1e8, word: "億" });
  expect(scaleFor([-5e4, 0])).toEqual({ div: 1e4, word: "萬" });
  expect(scaleFor([0, 9999])).toEqual({ div: 1, word: "" });
});

function acceptedValue(next: () => number): number {
  const r = next();
  if (r < 0.05) return 0;
  const edge = [VALUE_MIN, VALUE_ABS, VALUE_ABS - 0.125, VALUE_MIN * 1.0000001];
  const mag =
    r < 0.25
      ? edge[Math.floor(next() * edge.length)]!
      : 10 ** (Math.log10(VALUE_MIN) + next() * (Math.log10(VALUE_ABS) - Math.log10(VALUE_MIN)));
  return Math.min(VALUE_ABS, Math.max(VALUE_MIN, mag)) * (next() < 0.5 ? -1 : 1);
}

test("for any value from 1e-6 to 1e15, ticks are few, finite, increasing and cover it", () => {
  let seed = 0x5eed;
  const next = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  for (let n = 0; n < 20000; n++) {
    const a = acceptedValue(next);
    const b = n % 3 === 0 ? a : n % 3 === 1 ? acceptedValue(next) : a * (1 + next() * 1e-9);
    const lo = Math.min(a, b, ...(n % 2 === 0 ? [0] : []));
    const hi = Math.max(a, b, ...(n % 2 === 0 ? [0] : []));
    const ticks = niceTicks(lo, hi);
    const at = `niceTicks(${lo}, ${hi}) = [${ticks.join(", ")}]`;
    expect(ticks.length, at).toBeGreaterThanOrEqual(2);
    expect(ticks.length, at).toBeLessThanOrEqual(11);
    expect(ticks.every(Number.isFinite), at).toBe(true);
    expect(
      ticks.every((t, i) => i === 0 || t > ticks[i - 1]!),
      at,
    ).toBe(true);
    const step = ticks[1]! - ticks[0]!;
    expect(ticks[0]! - lo, at).toBeLessThanOrEqual(step * 1e-9);
    expect(hi - ticks.at(-1)!, at).toBeLessThanOrEqual(step * 1e-9);
  }
});

test("a range below 1e-6 still ends, with two distinct ticks", () => {
  for (const [lo, hi] of [
    [5e-324, 5e-324],
    [0, 5e-324],
    [-5e-324, 5e-324],
    [1e-7, 1e-7],
  ] as const) {
    const ticks = niceTicks(lo, hi);
    expect(ticks.length).toBeGreaterThanOrEqual(2);
    expect(ticks[0]).toBeLessThan(ticks.at(-1)!);
    expect(ticks.every(Number.isFinite)).toBe(true);
  }
});
