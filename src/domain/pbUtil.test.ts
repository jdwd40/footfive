/**
 * #245: the helpers the hook services share (pocketbase/pb_hooks/lib/pbUtil.js), once each instead of a copy per service.
 */
import { createRequire } from "node:module";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const require = createRequire(import.meta.url);
const lib = (f: string) => require(path.resolve(__dirname, "../../pocketbase/pb_hooks/lib/" + f));
const u = lib("pbUtil.js");

describe("PocketBase dates", () => {
  it("writes a Date or epoch ms in PocketBase's datetime form", () => {
    expect(u.toPbDate(new Date("2026-12-03T19:05:01.234Z"))).toBe("2026-12-03 19:05:01.234Z");
    expect(u.toPbDate(Date.UTC(2026, 0, 2, 3, 4, 5, 6))).toBe("2026-01-02 03:04:05.006Z");
  });

  it("reads PocketBase, ISO and zoned datetimes, treats a zoneless one as UTC, and is NaN when empty", () => {
    const at = Date.UTC(2026, 11, 3, 19, 5, 1, 234);
    expect(u.parsePbDate("2026-12-03 19:05:01.234Z")).toBe(at);
    expect(u.parsePbDate("2026-12-03 19:05:01.234")).toBe(at);
    expect(u.parsePbDate("  2026-12-03T19:05:01.234Z ")).toBe(at);
    expect(u.parsePbDate("2026-12-03 20:05:01.234+01:00")).toBe(at);
    expect(u.parsePbDate("2026-12-03 18:05:01.234-0100")).toBe(at);
    expect(u.parsePbDate(new Date(at))).toBe(at);
    expect(u.parsePbDate(null)).toBeNaN();
    expect(u.parsePbDate(undefined)).toBeNaN();
    expect(u.parsePbDate("")).toBeNaN();
  });

  it("round-trips", () => {
    const at = Date.UTC(2027, 5, 30, 23, 59, 59, 999);
    expect(u.parsePbDate(u.toPbDate(at))).toBe(at);
  });
});

describe("seeded RNG", () => {
  it("is the same stream it always was (every seeded match and draw depends on it)", () => {
    const r = u.mulberry32(42);
    expect([r(), r(), r()]).toEqual([0.6011037519201636, 0.44829055899754167, 0.8524657934904099]);
    expect(u.mulberry32(0)()).toBe(0.26642920868471265);
  });

  it("repeats for a seed, differs across seeds and stays in [0, 1)", () => {
    const a = u.mulberry32(7);
    const b = u.mulberry32(7);
    const c = u.mulberry32(8);
    const xs = Array.from({ length: 500 }, () => a());
    expect(Array.from({ length: 500 }, () => b())).toEqual(xs);
    expect(c()).not.toBe(xs[0]);
    expect(xs.every((x) => x >= 0 && x < 1)).toBe(true);
  });
});

describe("list parameter", () => {
  const g = globalThis as Record<string, unknown>;
  beforeAll(() => {
    g.BadRequestError = class BadRequestError extends Error {};
  });
  afterAll(() => {
    delete g.BadRequestError;
  });

  it("is the default when absent and the number when in range", () => {
    expect(u.listParam(undefined, 20, 100, "bad")).toBe(20);
    expect(u.listParam(null, 20, 100, "bad")).toBe(20);
    expect(u.listParam("", 20, 100, "bad")).toBe(20);
    expect(u.listParam("1", 20, 100, "bad")).toBe(1);
    expect(u.listParam(100, 20, 100, "bad")).toBe(100);
  });

  it("is a 400 with the caller's message for anything else", () => {
    for (const v of ["0", "101", "-1", "1.5", "abc", " 5", "12345678"]) {
      expect(() => u.listParam(v, 20, 100, "Invalid page"), v).toThrow(g.BadRequestError as new () => Error);
      expect(() => u.listParam(v, 20, 100, "Invalid page"), v).toThrow("Invalid page");
    }
  });
});

describe("single-row lookup", () => {
  it("asks for one row with the given sort and params, defaulting both, and returns it or null", () => {
    const calls: unknown[][] = [];
    const app = (rows: unknown[] | null) => ({ findRecordsByFilter: (...a: unknown[]) => (calls.push(a), rows) });
    expect(u.one(app([{ id: "r1" }]), "teams", "slug = {:s}", "-created", { s: "x" })).toEqual({ id: "r1" });
    expect(u.one(app([]), "teams", "id != ''")).toBeNull();
    expect(u.one(app(null), "teams", "id != ''")).toBeNull();
    expect(calls).toEqual([
      ["teams", "slug = {:s}", "-created", 1, 0, { s: "x" }],
      ["teams", "id != ''", "", 1, 0, {}],
      ["teams", "id != ''", "", 1, 0, {}],
    ]);
  });
});
