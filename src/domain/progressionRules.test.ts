// Issue #242: the pure decisions extracted from worldService.tickLocked, finaliseFixture
// and completeRound. The real-PocketBase paths (transactions, retries, legacy resume)
// stay covered by tests/integration/progression-lock.mjs, settlement-recovery.mjs and
// scripts/restart-recovery.mjs.
import { createRequire } from "node:module";
import path from "node:path";
import { describe, expect, it } from "vitest";

const require = createRequire(import.meta.url);
const lib = (f: string) => require(path.resolve(__dirname, "../../pocketbase/pb_hooks/lib", f));

type Rec = { id: string; get(k: string): unknown };
type Result = { winnerId: string; sh: number; sa: number; soh?: number; soa?: number; by: string; at: number; legacy?: boolean; state?: unknown };
type Patch = Record<string, number>;
const ws = lib("worldService.js") as {
  progressionSettled: (ms: Rec | null) => boolean;
  resultPending: (r: Result | null, now: number) => boolean;
  fixtureResultFields: (r: Result) => [string, unknown][];
  teamRecordPatch: (r: Result, gf: number, ga: number, won: boolean, roundKey: string) => Patch;
  teamRecordPatches: (r: Result, homeId: string, awayId: string, roundKey: string) => [string, Patch][];
  loserOf: (r: Result, homeId: string, awayId: string) => string;
  matchSummaryExtra: (r: Result, events: unknown[]) => Record<string, unknown>;
  resumeBlocked: (round: Rec, t: Rec) => boolean;
  isCurrentRound: (latest: Rec | null, round: Rec) => boolean;
  roundTally: (fixtures: Rec[]) => { fixtures: Rec[]; winners: Record<string, string>; finished: number; champion: string } | null;
  nextDrawAt: (start: number, now: number, T: { windowMs: number }) => number;
  roundStep: (round: Rec | null, now: number) => string | null;
  fixtureTickAction: (fx: Rec, ms: Rec | null) => string | null;
};

const rec = (id: string, data: Record<string, unknown>): Rec => ({ id, get: (k) => data[k] });
const pbDate = (ms: number) => new Date(ms).toISOString().replace("T", " ").replace("Z", "") + "Z";

describe("finaliseFixture rules", () => {
  it("progressionSettled: missing or already settled match states are skipped", () => {
    expect(ws.progressionSettled(null)).toBe(true);
    expect(ws.progressionSettled(rec("m", { progression_settled: true }))).toBe(true);
    expect(ws.progressionSettled(rec("m", { progression_settled: false }))).toBe(false);
    expect(ws.progressionSettled(rec("m", {}))).toBe(false);
  });

  it("resultPending: no result, or a final whistle still in the future", () => {
    const r = { winnerId: "H", sh: 1, sa: 0, by: "normal", at: 100 };
    expect(ws.resultPending(null, 100)).toBe(true);
    expect(ws.resultPending(r, 99)).toBe(true);
    expect(ws.resultPending(r, 100)).toBe(false);
    expect(ws.resultPending({ ...r, at: NaN }, 100)).toBe(false);
  });

  it("fixtureResultFields: the public result, finish time rounded", () => {
    expect(ws.fixtureResultFields({ winnerId: "A", sh: 2, sa: 2, soh: 3, soa: 4, by: "pens", at: 1234.6 })).toEqual([
      ["status", "finished"],
      ["winner_team", "A"],
      ["score_home", 2],
      ["score_away", 2],
      ["shootout_home", 3],
      ["shootout_away", 4],
      ["decided_by", "pens"],
      ["finished_ms", 1235],
    ]);
  });

  const zero = { shootout_wins: 0, shootout_losses: 0, normal_time_wins: 0, extra_time_wins: 0, finals_reached: 0 };
  it("teamRecordPatch: a normal-time win and loss", () => {
    const r = { winnerId: "H", sh: 3, sa: 1, by: "normal", at: 1 };
    expect(ws.teamRecordPatch(r, 3, 1, true, "r16")).toEqual({ ...zero, played: 1, wins: 1, draws: 0, losses: 0, goals_for: 3, goals_against: 1, normal_time_wins: 1 });
    expect(ws.teamRecordPatch(r, 1, 3, false, "r16")).toEqual({ ...zero, played: 1, wins: 0, draws: 0, losses: 1, goals_for: 1, goals_against: 3 });
  });
  it("teamRecordPatch: a level score decided on penalties counts as a draw plus a shootout result", () => {
    const r = { winnerId: "A", sh: 1, sa: 1, by: "pens", at: 1 };
    expect(ws.teamRecordPatch(r, 1, 1, true, "final")).toEqual({ ...zero, played: 1, wins: 0, draws: 1, losses: 0, goals_for: 1, goals_against: 1, shootout_wins: 1, finals_reached: 1 });
    expect(ws.teamRecordPatch(r, 1, 1, false, "final")).toEqual({ ...zero, played: 1, wins: 0, draws: 1, losses: 0, goals_for: 1, goals_against: 1, shootout_losses: 1, finals_reached: 1 });
  });
  it("teamRecordPatch: an extra-time win", () => {
    const r = { winnerId: "H", sh: 2, sa: 1, by: "aet", at: 1 };
    expect(ws.teamRecordPatch(r, 2, 1, true, "sf")).toMatchObject({ wins: 1, extra_time_wins: 1, normal_time_wins: 0, finals_reached: 0 });
  });
  it("teamRecordPatches and loserOf: home then away, from each side's view", () => {
    const r = { winnerId: "A", sh: 0, sa: 2, by: "normal", at: 1 };
    const [[h, hp], [a, ap]] = ws.teamRecordPatches(r, "H", "A", "qf");
    expect([h, hp.losses, hp.goals_for, hp.goals_against]).toEqual(["H", 1, 0, 2]);
    expect([a, ap.wins, ap.goals_for, ap.goals_against, ap.normal_time_wins]).toEqual(["A", 1, 2, 0, 1]);
    expect(ws.loserOf(r, "H", "A")).toBe("H");
    expect(ws.loserOf({ ...r, winnerId: "H" }, "H", "A")).toBe("A");
  });

  const players = { home: { players: [{ id: "p1" }] }, away: { players: [{ id: "p2" }] } };
  it("matchSummaryExtra: shootout kicks, last published stats and both squads", () => {
    const kicks = [
      { side: "home", taker: "p1", outcome: "goal" },
      { side: "away", taker: "p2", outcome: "save" },
      { side: "home", taker: "p3", outcome: "woodwork" },
    ];
    const x = [
      [5, 3, 1, 2, 4, 1, 0, 1],
      [6, 2, 2, 1, 3, 0, 0, 0],
    ];
    const events = [
      { t: "goal", side: "home", p: "p1", min: 10, text: "Goal", st: { x: [[0], [0]], pos: 40 } },
      { t: "kickoff", st: { x, pos: 55 } },
    ];
    const extra = ws.matchSummaryExtra({ winnerId: "H", sh: 1, sa: 1, by: "pens", at: 1, state: { so: { kicks }, teams: players } }, events);
    expect(extra).toMatchObject({
      events: [{ type: "goal", team: "home", player: "p1", minute: 10, message: "Goal" }],
      wentExtraTime: true,
      wentShootout: true,
      shootoutKicks: [
        { kickIndex: 1, team: "home", player: "p1", outcome: "goal" },
        { kickIndex: 2, team: "away", player: "p2", outcome: "save" },
        { kickIndex: 3, team: "home", player: "p3", outcome: "miss" },
      ],
      players: { home: [{ id: "p1" }], away: [{ id: "p2" }] },
    });
    expect(extra.stats).toMatchObject({ home: { possession: 55, shots: 5, penalties_awarded: 1 }, away: { possession: 45, shots: 6 } });
  });
  it("matchSummaryExtra: no shootout and no published events give empty kicks and zero stats", () => {
    const extra = ws.matchSummaryExtra({ winnerId: "H", sh: 1, sa: 0, by: "normal", at: 1, state: { teams: players } }, []);
    expect(extra).toMatchObject({ events: [], wentExtraTime: false, wentShootout: false, shootoutKicks: [] });
    expect(extra.stats).toMatchObject({ home: { possession: 50, shots: 0 }, away: { possession: 50, red_cards: 0 } });
  });
});

describe("completeRound rules", () => {
  const t = (status: string) => rec("t1", { status });
  it("resumeBlocked: only a completed, progression-done round of an active championship resumes", () => {
    const round = (done: boolean, status: string) => rec("r1", { progression_done: done, status });
    expect(ws.resumeBlocked(round(true, "completed"), t("active"))).toBe(false);
    expect(ws.resumeBlocked(round(false, "completed"), t("active"))).toBe(true);
    expect(ws.resumeBlocked(round(true, "live"), t("active"))).toBe(true);
    expect(ws.resumeBlocked(round(true, "completed"), t("complete"))).toBe(true);
  });
  it("isCurrentRound: the round must still be the championship's latest", () => {
    const r = rec("r1", {});
    expect(ws.isCurrentRound(rec("r1", {}), r)).toBe(true);
    expect(ws.isCurrentRound(rec("r2", {}), r)).toBe(false);
    expect(ws.isCurrentRound(null, r)).toBe(false);
  });

  const fx = (slot: string, data: Record<string, unknown>) => rec("f" + slot, { slot, status: "finished", ...data });
  it("roundTally: winners by slot, the latest finish and the first fixture's winner", () => {
    const fixtures = [fx("1", { winner_team: "A", finished_ms: 500 }), fx("2", { winner_team: "B", finished_ms: 900 }), fx("3", { winner_team: "C" })];
    expect(ws.roundTally(fixtures)).toEqual({ fixtures, winners: { "1": "A", "2": "B", "3": "C" }, finished: 900, champion: "A" });
  });
  it("roundTally: null with no fixtures, an unfinished one, or a finished one without a winner", () => {
    expect(ws.roundTally([])).toBeNull();
    expect(ws.roundTally([fx("1", { winner_team: "A" }), fx("2", { status: "live", winner_team: "B" })])).toBeNull();
    expect(ws.roundTally([fx("1", { winner_team: "A" }), fx("2", {})])).toBeNull();
  });
});

describe("tickLocked rules", () => {
  it("nextDrawAt: at least a second away; a fresh install opens the fixture window now", () => {
    const T = { windowMs: 60_000 };
    expect(ws.nextDrawAt(50_000, 10_000, T)).toBe(50_000);
    expect(ws.nextDrawAt(5_000, 10_000, T)).toBe(11_000);
    expect(ws.nextDrawAt(NaN, 10_000, T)).toBe(70_000);
  });

  it("roundStep: repair a missing round, wait for or kick off a scheduled one, resume, play, else stop", () => {
    const at = 5_000_000;
    const round = (status: string) => rec("r1", { status, scheduled_at: pbDate(at) });
    expect(ws.roundStep(null, at)).toBe("repair");
    for (const s of ["scheduled", "management"]) {
      expect(ws.roundStep(round(s), at - 1)).toBe("wait");
      expect(ws.roundStep(round(s), at)).toBe("kickoff");
    }
    expect(ws.roundStep(rec("r1", { status: "scheduled" }), at)).toBe("kickoff");
    expect(ws.roundStep(round("completed"), at)).toBe("resume");
    expect(ws.roundStep(round("live"), at)).toBe("live");
    expect(ws.roundStep(round("cancelled"), at)).toBeNull();
  });

  it("fixtureTickAction: finalise pre-v2 finished fixtures, restart legacy, advance v2, settle finalised", () => {
    const live = rec("f", { status: "live" });
    expect(ws.fixtureTickAction(rec("f", { status: "finished", finished_ms: 10 }), null)).toBeNull();
    expect(ws.fixtureTickAction(rec("f", { status: "finished" }), null)).toBe("finalise");
    expect(ws.fixtureTickAction(live, null)).toBeNull();
    expect(ws.fixtureTickAction(live, rec("m", { sim_version: 1, finalised: false }))).toBe("restart");
    expect(ws.fixtureTickAction(live, rec("m", {}))).toBe("restart");
    expect(ws.fixtureTickAction(live, rec("m", { sim_version: 2, finalised: false }))).toBe("advance");
    expect(ws.fixtureTickAction(live, rec("m", { sim_version: 2, finalised: true }))).toBe("settle");
    expect(ws.fixtureTickAction(live, rec("m", { sim_version: 1, finalised: true }))).toBe("settle");
  });
});
