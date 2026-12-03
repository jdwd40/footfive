// Issue #242: the pure placement rules extracted from bettingService.placeBet.
// The real-PocketBase paths (transactions, idempotency, settlement) stay covered by
// tests/integration/e2e-api.mjs and settlement-recovery.mjs.
import { createRequire } from "node:module";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const require = createRequire(import.meta.url);
const lib = (f: string) => require(path.resolve(__dirname, "../../pocketbase/pb_hooks/lib", f));

type Rec = { id: string; get(k: string): unknown };
type Priced = { odds: number; label: string; selection: string; seq?: number; fixture?: Rec; round?: Rec; tournament?: Rec };
type Req = { market: string; selection: string; fixtureId: string; key: string; error: string | null };
type Pick = { odds?: number | null; selection?: string; label?: string; error?: string | null };
const bet = lib("bettingService.js") as {
  rejectIf: (msg: string | null | undefined) => void;
  betRequest: (userId: string, body: Record<string, unknown>) => Req;
  betTerms: (body: Record<string, unknown>) => { stake?: number; confirmed?: number; error: string | null };
  fixtureQuote: (fx: Rec, c: unknown, found: unknown, selection: string) => Priced;
  wideClosedError: (wm: unknown, market: string) => string | null;
  wideSelection: (wm: unknown, selection: string) => Pick;
  semisPick: (odds: unknown, ids: string[], abbr: (id: string) => string) => Pick;
  oddsChangedError: (odds: number, confirmed: number) => string | null;
  fixtureBetClosed: (cur: { seq: number } | null, priced: Priced, placedAt: number) => string | null;
  roundBetClosed: (r: Rec, placedAt: number) => string | null;
  betFields: (userId: string, req: Req, priced: Priced, stake: number, placedAt: number) => [string, unknown][];
};

const rec = (id: string, data: Record<string, unknown>): Rec => ({ id, get: (k) => data[k] });
const pbDate = (ms: number) => new Date(ms).toISOString().replace("T", " ").replace("Z", "") + "Z";

const g = globalThis as Record<string, unknown>;
class BadRequestError extends Error {}
beforeEach(() => {
  g.BadRequestError = BadRequestError;
});
afterEach(() => {
  delete g.BadRequestError;
});

describe("rejectIf", () => {
  it("throws a BadRequestError with the message, and nothing without one", () => {
    expect(() => bet.rejectIf("Nope")).toThrow(BadRequestError);
    expect(() => bet.rejectIf("Nope")).toThrow("Nope");
    expect(() => bet.rejectIf(null)).not.toThrow();
    expect(() => bet.rejectIf("")).not.toThrow();
  });
});

describe("betRequest", () => {
  it("normalises the body and keys the bet on user and request id (max 64 chars)", () => {
    const long = "x".repeat(80);
    expect(bet.betRequest("u1", { market: "winner", selection: "home", fixtureId: "fx1", requestId: long })).toEqual({
      market: "winner",
      selection: "home",
      fixtureId: "fx1",
      key: "bet:u1:" + "x".repeat(64),
      error: null,
    });
  });
  it("defaults missing fields to empty strings and flags a missing request id", () => {
    expect(bet.betRequest("u1", {})).toEqual({ market: "", selection: "", fixtureId: "", key: "bet:u1:", error: "Missing request id" });
  });
});

describe("betTerms", () => {
  it("returns the stake and confirmed odds", () => {
    expect(bet.betTerms({ stake: 50, odds: "2.5" })).toEqual({ stake: 50, confirmed: 2.5, error: null });
    expect(bet.betTerms({ stake: 1, odds: 1.01 })).toMatchObject({ error: null });
  });
  it("rejects a bad stake before the odds", () => {
    expect(bet.betTerms({ stake: 1.5 })).toEqual({ error: "Stake must be a whole number of credits" });
    expect(bet.betTerms({ stake: 100001, odds: 2 })).toEqual({ error: "Maximum stake is 100000 credits" });
  });
  it("rejects missing or sub-1.01 confirmed odds", () => {
    for (const odds of [undefined, "x", 1, 1.009]) expect(bet.betTerms({ stake: 5, odds })).toEqual({ error: "Missing confirmed odds" });
  });
});

describe("fixtureQuote", () => {
  it("prices and labels the selection", () => {
    const fx = rec("fx1", {});
    const c = { seq: 7, card: { home: { abbreviation: "AAA" }, away: { abbreviation: "BBB" } } };
    const found = { odds: 2.2, market: { title: "To qualify" }, sel: { label: "AAA" } };
    expect(bet.fixtureQuote(fx, c, found, "home")).toEqual({ odds: 2.2, fixture: fx, seq: 7, selection: "home", label: "AAA v BBB · To qualify: AAA" });
  });
});

describe("wideClosedError", () => {
  it("is null for an open market and names the closing rule otherwise", () => {
    expect(bet.wideClosedError({ key: "champion" }, "champion")).toBeNull();
    expect(bet.wideClosedError(undefined, "round_first")).toBe("This market closes at kick-off");
    expect(bet.wideClosedError(undefined, "champion")).toBe("Championship markets close when the Round of 16 kicks off");
    expect(bet.wideClosedError(undefined, "semis")).toBe("Championship markets close when the Round of 16 kicks off");
  });
});

describe("wideSelection", () => {
  const wm = { title: "First to score", sel: [{ id: "t1", label: "One", odds: 3.4 }, { id: "t2", label: "Two", odds: null }] };
  it("prices a listed selection", () => {
    expect(bet.wideSelection(wm, "t1")).toEqual({ odds: 3.4, selection: "t1", label: "First to score: One" });
  });
  it("rejects an unknown or unpriced selection", () => {
    expect(bet.wideSelection(wm, "t9")).toEqual({ error: "Selection unavailable" });
    expect(bet.wideSelection(wm, "t2")).toEqual({ error: "Selection unavailable" });
  });
});

describe("semisPick", () => {
  const abbr = (id: string) => id.toUpperCase();
  it("prices the product of reach-SF chances and lists the picks", () => {
    const odds = { reachSF: { a: 0.9, b: 0.9, c: 0.9, d: 0.9 } };
    const p = bet.semisPick(odds, ["a", "b", "c", "d"], abbr);
    expect(p.error).toBeNull();
    expect(p.odds).toBeGreaterThan(1);
    expect(p).toMatchObject({ selection: "a,b,c,d", label: "Semi-finalists: A, B, C, D" });
  });
  it("is unavailable when the price is too long", () => {
    const p = bet.semisPick({ reachSF: { a: 0.9 } }, ["a", "zz"], abbr);
    expect(p).toMatchObject({ odds: null, selection: "a,zz", label: "Semi-finalists: A, ZZ", error: "Selection unavailable" });
  });
});

describe("oddsChangedError", () => {
  it("rejects only a worse price, with float tolerance", () => {
    expect(bet.oddsChangedError(2, 2)).toBeNull();
    expect(bet.oddsChangedError(2.5, 2)).toBeNull();
    expect(bet.oddsChangedError(2.3 - 1e-12, 2.3)).toBeNull();
    expect(bet.oddsChangedError(1.9, 2)).toBe("Odds changed to 1.90. Review and confirm again.");
  });
});

describe("fixtureBetClosed", () => {
  const kick = 1_000_000;
  const priced = (status: string, seq = 0): Priced => ({ odds: 2, label: "L", selection: "home", seq, fixture: rec("fx1", { status, scheduled_at: pbDate(kick) }) });
  it("rejects when anything was published since pricing", () => {
    expect(bet.fixtureBetClosed({ seq: 3 }, priced("live", 2), kick + 5)).toBe("Match moved on — prices updated. Review and confirm again.");
    expect(bet.fixtureBetClosed(null, priced("live", 1), kick + 5)).toBe("Match moved on — prices updated. Review and confirm again.");
  });
  it("rejects a scheduled fixture at or after kick-off", () => {
    expect(bet.fixtureBetClosed(null, priced("scheduled"), kick)).toBe("Kick-off in progress — try again in a moment.");
    expect(bet.fixtureBetClosed({ seq: 0 }, priced("scheduled"), kick - 1)).toBeNull();
  });
  it("accepts a live fixture at the priced sequence", () => {
    expect(bet.fixtureBetClosed({ seq: 4 }, priced("live", 4), kick + 5)).toBeNull();
  });
});

describe("roundBetClosed", () => {
  const at = 2_000_000;
  it("is open only while the round is scheduled and before its start", () => {
    expect(bet.roundBetClosed(rec("r1", { status: "scheduled", scheduled_at: pbDate(at) }), at - 1)).toBeNull();
    expect(bet.roundBetClosed(rec("r1", { status: "scheduled", scheduled_at: pbDate(at) }), at)).toBe("This market has closed");
    expect(bet.roundBetClosed(rec("r1", { status: "live", scheduled_at: pbDate(at) }), at - 1)).toBe("This market has closed");
  });
});

describe("betFields", () => {
  const fx = rec("fx1", { round: "r1", tournament: "t1", home_team: "H", away_team: "A" });
  const req = (market: string): Req => ({ market, selection: "", fixtureId: "", key: "bet:u1:q", error: null });
  const tail = (market: string, selection: string, label: string, odds: number) => [
    ["market", market],
    ["selection", selection],
    ["label", label],
    ["stake", 10],
    ["odds", odds],
    ["status", "open"],
    ["settled", false],
    ["placed_ms", 123],
    ["idempotency_key", "bet:u1:q"],
  ];
  it("writes a winner bet on the selected side's team", () => {
    expect(bet.betFields("u1", req("winner"), { odds: 2, label: "AAA v BBB", selection: "home", fixture: fx }, 10, 123)).toEqual([
      ["user", "u1"],
      ["fixture", "fx1"],
      ["round", "r1"],
      ["tournament", "t1"],
      ["selection_team", "H"],
      ...tail("winner", "home", "AAA v BBB @ 2.00", 2),
    ]);
    expect(bet.betFields("u1", req("winner"), { odds: 2, label: "L", selection: "away", fixture: fx }, 10, 123)[4]).toEqual(["selection_team", "A"]);
  });
  it("leaves other fixture markets without a team", () => {
    expect(bet.betFields("u1", req("exact"), { odds: 7.5, label: "L", selection: "2-1", fixture: fx }, 10, 123)).toEqual([
      ["user", "u1"],
      ["fixture", "fx1"],
      ["round", "r1"],
      ["tournament", "t1"],
      ...tail("exact", "2-1", "L @ 7.50", 7.5),
    ]);
  });
  it("keys round-wide bets on round and tournament, with a team for champion and round-first", () => {
    const wide = (selection: string): Priced => ({ odds: 4, label: "W", selection, round: rec("r9", {}), tournament: rec("t9", {}) });
    for (const market of ["champion", "round_first"]) {
      expect(bet.betFields("u1", req(market), wide("T3"), 10, 123)).toEqual([
        ["user", "u1"],
        ["round", "r9"],
        ["tournament", "t9"],
        ["selection_team", "T3"],
        ...tail(market, "T3", "W @ 4.00", 4),
      ]);
    }
    expect(bet.betFields("u1", req("champion"), wide(""), 10, 123)).toEqual([["user", "u1"], ["round", "r9"], ["tournament", "t9"], ...tail("champion", "", "W @ 4.00", 4)]);
    expect(bet.betFields("u1", req("semis"), wide("a,b,c,d"), 10, 123)).toEqual([["user", "u1"], ["round", "r9"], ["tournament", "t9"], ...tail("semis", "a,b,c,d", "W @ 4.00", 4)]);
  });
});
