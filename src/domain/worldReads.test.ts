// Issue #236: projections read the existing world and never initialise it or repair teams.
// Every view applies the one shared draw-visibility rule to the existing world's timing,
// identically just before and at the boundary. Real routes and rows are covered by
// tests/integration/world-reads.mjs.
import { createRequire } from "node:module";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const require = createRequire(import.meta.url);
const lib = (f: string) => path.resolve(__dirname, "../../pocketbase/pb_hooks/lib", f);
type View = Record<string, unknown>;
const world = require(lib("worldService.js")) as {
  liveView: (app: unknown) => View;
  matchView: (app: unknown, id: string, since: number, userId: string | null) => View;
  worldSnapshot: (app: unknown, userId: string | null) => View;
  publicScoreboard: (app: unknown) => View | null;
  listTeams: (app: unknown) => View[];
  findWorld: (app: unknown) => unknown;
  isWorldUnavailable: (err: unknown) => boolean;
  drawHidden: (round: unknown, T: unknown, now: number) => boolean;
  drawVisibleAt: (round: unknown, T: unknown) => number;
  timing: (w: unknown) => { windowMs: number };
};
const betting = require(lib("bettingService.js")) as {
  wideMarkets: (app: unknown, userId: string | null) => { markets: { key: string }[] };
  fixtureMarkets: (app: unknown, userId: string | null, fixtureId: string) => { markets: unknown[] };
};

type Row = Record<string, unknown> & { id: string };
const pbDate = (ms: number) => new Date(ms).toISOString().replace("T", " ").replace("Z", "") + "Z";
const MIN = 60_000;
const BASE = Date.parse("2026-12-03T12:00:00Z");
const KICKOFF = BASE + 10 * MIN;
const VISIBLE = KICKOFF - 5 * MIN; // fixtures_window_minutes = 5

class FakeRecord {
  static seq = 0;
  id: string;
  collectionName: string;
  data: Record<string, unknown> = {};
  constructor(col?: { name: string }) {
    this.collectionName = col ? col.name : "";
    this.id = "new" + ++FakeRecord.seq;
  }
  get(k: string) {
    return this.data[k];
  }
  set(k: string, v: unknown) {
    this.data[k] = v;
  }
}

/** In-memory app answering the projection queries; any save or transaction is recorded. */
function fakeApp(tables: Record<string, Row[]>) {
  const rec = (name: string, row: Row) => Object.assign(new FakeRecord({ name }), { id: row.id, data: { ...row } });
  const rows = (name: string) => (tables[name] || []).map((r) => rec(name, r));
  const by = (name: string, k: string, v: unknown) => rows(name).filter((r) => r.get(k) === v);
  const app = {
    writes: [] as string[],
    findCollectionByNameOrId: (name: string) => ({ name }),
    findRecordById: (name: string, id: string) => {
      const r = (tables[name] || []).find((x) => x.id === id);
      if (!r) throw new Error("sql: no rows in result set");
      return rec(name, r);
    },
    findRecordsByFilter: (name: string, filter: string, _s: string, _l: number, _o: number, p: Record<string, string> = {}) => {
      if (name === "world") return by("world", "key", "main");
      if (name === "shared_tournaments") return by(name, "status", filter.includes("active") ? "active" : "complete");
      if (name === "shared_rounds") return by(name, "tournament", p.t);
      if (name === "shared_fixtures" && filter.startsWith("round =")) return by(name, "round", p.r);
      if (filter.includes("manager = {:u}")) return by(name, "manager", p.u);
      if (filter.includes("team = {:t}")) return by(name, "team", p.t);
      if (name === "proball_teams" || name === "global_team_records") return rows(name);
      return [];
    },
    save: (r: FakeRecord) => app.writes.push(`save ${r.collectionName}/${r.id}`),
    runInTransaction: () => app.writes.push("transaction"),
  };
  return app;
}

function tables(): Record<string, Row[]> {
  const teams: Row[] = [];
  const players: Row[] = [];
  for (let i = 0; i < 4; i++) {
    // Deliberately stale kit colours: reads must serve them as stored, never repair them.
    teams.push({ id: `team${i}`, slug: `slug${i}`, name: `Team ${i}`, abbreviation: `T${i}`, grade: "B", primary_color: "#000000", secondary_color: "#000000", manager: "", sort_order: i + 1 });
    for (let p = 0; p < 6; p++) {
      players.push({ id: `team${i}p${p}`, team: `team${i}`, name: `P${i}${p}`, role: p === 0 ? "gk" : "mid", attack: 50, defence: 50, energy: 100, condition: 100, is_starter: p < 5, intensity: "balanced", sort_order: p });
    }
  }
  return {
    world: [{ id: "w1", key: "main", fixtures_window_minutes: 5, championship_gap_minutes: 10, between_round_minutes: 1, match_minute_real_seconds: 6 }],
    proball_teams: teams,
    proball_players: players,
    global_team_records: [],
    shared_tournaments: [{ id: "t1", number: 2, status: "active", current_round: "r16", starts_at: pbDate(KICKOFF) }],
    shared_rounds: [{ id: "r1", tournament: "t1", round_key: "r16", label: "Round of 16", status: "scheduled", scheduled_at: pbDate(KICKOFF) }],
    shared_fixtures: [
      { id: "fx1", round: "r1", tournament: "t1", slot: "R16_1", bracket_index: 0, status: "scheduled", home_team: "team0", away_team: "team1", scheduled_at: pbDate(KICKOFF) },
      { id: "fx2", round: "r1", tournament: "t1", slot: "R16_2", bracket_index: 1, status: "scheduled", home_team: "team2", away_team: "team3", scheduled_at: pbDate(KICKOFF) },
    ],
  };
}

const g = globalThis as Record<string, unknown>;
beforeEach(() => {
  vi.useFakeTimers();
  g.Record = FakeRecord;
  g.BadRequestError = class BadRequestError extends Error {};
  g.ForbiddenError = class ForbiddenError extends Error {};
});
afterEach(() => {
  vi.useRealTimers();
  for (const k of ["Record", "BadRequestError", "ForbiddenError"]) delete g[k];
});

/** What each view reveals about the pre-drawn R16 at the current instant. */
function revealed(app: ReturnType<typeof fakeApp>) {
  const live = world.liveView(app);
  const board = world.publicScoreboard(app)!;
  const snap = world.worldSnapshot(app, null);
  let match = true;
  try {
    world.matchView(app, "fx1", 0, null);
  } catch (err) {
    expect(String(err)).toMatch(/fixture not announced/);
    match = false;
  }
  let fixtureMarkets = true;
  try {
    betting.fixtureMarkets(app, null, "fx1");
  } catch (err) {
    expect(String(err)).toMatch(/Betting opens when the fixtures are announced/);
    fixtureMarkets = false;
  }
  return {
    live: (live.fixtures as unknown[]).length > 0,
    liveMode: live.mode,
    scoreboard: (board.fixtures as unknown[]).length > 0,
    scoreboardState: board.state,
    world: snap.tournament !== null && snap.activeRound !== null,
    match,
    wideMarkets: betting.wideMarkets(app, null).markets.some((m) => m.key === "round_first"),
    fixtureMarkets,
  };
}

describe("shared draw visibility (existing world timing)", () => {
  it("uses the existing world's fixture window", () => {
    const app = fakeApp(tables());
    const T = world.timing(world.findWorld(app));
    const round = app.findRecordById("shared_rounds", "r1");
    expect(world.drawVisibleAt(round, T)).toBe(VISIBLE);
    expect(world.drawHidden(round, T, VISIBLE - 1)).toBe(true);
    expect(world.drawHidden(round, T, VISIBLE)).toBe(false);
    expect(world.drawHidden(null, T, VISIBLE - 1)).toBe(false);
  });

  it("every view hides the draw immediately before the boundary", () => {
    vi.setSystemTime(VISIBLE - 1);
    const app = fakeApp(tables());
    expect(revealed(app)).toEqual({
      live: false, liveMode: "idle", scoreboard: false, scoreboardState: "idle",
      world: false, match: false, wideMarkets: false, fixtureMarkets: false,
    });
    expect(app.writes).toEqual([]);
  });

  it("every view reveals the draw at the boundary", () => {
    vi.setSystemTime(VISIBLE);
    const app = fakeApp(tables());
    expect(revealed(app)).toEqual({
      live: true, liveMode: "fixtures", scoreboard: true, scoreboardState: "fixtures",
      world: true, match: true, wideMarkets: true, fixtureMarkets: true,
    });
    expect(app.writes).toEqual([]);
  });
});

describe("reads without a world", () => {
  it("each view reports world_unavailable and writes nothing; the scoreboard returns null", () => {
    vi.setSystemTime(VISIBLE);
    const app = fakeApp({ ...tables(), world: [] });
    const reads: [string, () => unknown][] = [
      ["live", () => world.liveView(app)],
      ["match", () => world.matchView(app, "fx1", 0, null)],
      ["world", () => world.worldSnapshot(app, null)],
      ["teams", () => world.listTeams(app)],
      ["markets", () => betting.wideMarkets(app, null)],
      ["fixture markets", () => betting.fixtureMarkets(app, null, "fx1")],
    ];
    for (const [name, read] of reads) {
      let caught: unknown = null;
      try {
        read();
      } catch (err) {
        caught = err;
      }
      expect(world.isWorldUnavailable(caught), name).toBe(true);
    }
    expect(world.publicScoreboard(app)).toBeNull();
    expect(app.writes).toEqual([]);
  });

  it("a missing schema is unavailable too, not an initialisation", () => {
    const app = { ...fakeApp(tables()), findCollectionByNameOrId: () => { throw new Error("missing collection"); } };
    expect(world.findWorld(app)).toBeNull();
    expect(() => world.liveView(app)).toThrow(/world_unavailable/);
    expect(app.writes).toEqual([]);
  });
});

describe("team reads with stale setup", () => {
  it("lists stored kit colours and incomplete teams without repairing them", () => {
    const app = fakeApp(tables());
    const teams = world.listTeams(app);
    expect(teams).toHaveLength(4);
    expect(teams.every((t) => t.primary_color === "#000000")).toBe(true);
    expect(app.writes).toEqual([]);
  });
});
