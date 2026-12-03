import { createRequire } from "node:module";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

type Row = Record<string, unknown>;
type Rec = { id: string; get: (key: string) => unknown };

const require = createRequire(import.meta.url);
const records = require(
  path.resolve(__dirname, "../../pocketbase/pb_hooks/lib/recordsService.js"),
) as {
  recordsOverview: (app: unknown) => Row & { highlights: Record<string, Row | null>; teams: Row[] };
  teamRecordRow: (team: Rec, record?: Rec) => Row;
  teamLeaders: (list: Row[]) => Record<string, Row | null>;
  recentChampions: (tournaments: Rec[] | null) => Row[];
  playerLeaders: (players: Row[]) => Record<string, Row | null>;
};

function rec(id: string, values: Record<string, unknown>): Rec {
  return { id, get: (key: string) => values[key] };
}

function team(id: string, extra: Record<string, unknown> = {}) {
  return rec(id, { name: `Team ${id}`, grade: "A", badge_key: "bk", primary_color: "#0ff", ...extra });
}

function stats(values: Partial<Record<string, number>>): Row {
  return { championships: 0, wins: 0, played: 0, goals_for: 0, goals_against: 0, shootout_wins: 0, ...values };
}

describe("records overview team rows", () => {
  it("keeps the response key order and fills missing stats with zero", () => {
    const row = records.teamRecordRow(team("t1", { manager: "", treasury: null }));
    expect(Object.keys(row)).toEqual([
      "id", "name", "grade", "badge_key", "primary_color", "managerId", "managerName",
      "championships", "wins", "draws", "losses", "played", "goals_for", "goals_against",
      "shootout_wins", "shootout_losses", "treasury", "goal_diff", "win_pct",
    ]);
    expect(row).toMatchObject({ managerId: null, managerName: null, wins: 0, played: 0, treasury: 0, goal_diff: 0, win_pct: 0 });
  });

  it("derives goal difference and a one-decimal win percentage from the global record", () => {
    const row = records.teamRecordRow(
      team("t1", { manager: "u1", treasury: 0 }),
      rec("r1", { wins: 2, played: 3, goals_for: 5, goals_against: 7, championships: null }),
    );
    expect(row).toMatchObject({ managerId: "u1", treasury: 0, championships: 0, goal_diff: -2, win_pct: 66.7 });
  });
});

describe("records overview team leaders", () => {
  it("is all null for no teams", () => {
    expect(records.teamLeaders([])).toEqual({ mostChamp: null, mostWins: null, mostGoals: null, bestDef: null, mostSO: null });
  });

  it("keeps the earlier team on a tie and takes a strictly better later team", () => {
    const a = stats({ championships: 1, wins: 3, goals_for: 4, shootout_wins: 2 });
    const b = stats({ championships: 1, wins: 4, goals_for: 4, shootout_wins: 3 });
    const leaders = records.teamLeaders([a, b]);
    expect(leaders.mostChamp).toBe(a);
    expect(leaders.mostWins).toBe(b);
    expect(leaders.mostGoals).toBe(a);
    expect(leaders.mostSO).toBe(b);
  });

  it("gives best defence to a team that has played over an unplayed first team", () => {
    const unplayed = stats({ goals_against: 0 });
    const leaky = stats({ played: 3, goals_against: 9 });
    const tight = stats({ played: 3, goals_against: 2 });
    const later = stats({ played: 0, goals_against: 0 });
    expect(records.teamLeaders([unplayed, leaky, tight, later]).bestDef).toBe(tight);
    expect(records.teamLeaders([unplayed, later]).bestDef).toBe(unplayed);
  });
});

describe("records overview recent champions", () => {
  it("maps at most eight summaries in the given order", () => {
    const sums = Array.from({ length: 10 }, (_, i) => rec(`s${i}`, {
      number: 10 - i, champion_name: `C${i}`, runner_up_name: `R${i}`, completed_at: "2026-10-09 12:00:00.000Z",
    }));
    const champions = records.recentChampions(sums);
    expect(champions).toHaveLength(8);
    expect(champions[0]).toEqual({ number: 10, champion: "C0", runnerUp: "R0", completedAt: "2026-10-09 12:00:00.000Z" });
    expect(records.recentChampions(null)).toEqual([]);
  });
});

describe("records overview player leaders", () => {
  it("is all null without players", () => {
    expect(records.playerLeaders([])).toEqual({ topPlayer: null, topScorer: null, mostCarded: null });
  });

  it("weights a red card as two yellows and keeps the earlier player on a tie", () => {
    const yellows = { goals: 1, yellowCards: 2, redCards: 0, championships: 0 };
    const red = { goals: 3, yellowCards: 0, redCards: 1, championships: 0 };
    const worse = { goals: 0, yellowCards: 1, redCards: 1, championships: 0 };
    expect(records.playerLeaders([yellows, red]).mostCarded).toBe(yellows);
    expect(records.playerLeaders([yellows, red, worse]).mostCarded).toBe(worse);
    expect(records.playerLeaders([yellows, red]).topScorer).toBe(red);
  });

  it("names the champion player, else the first player, as most successful", () => {
    const scorer = { goals: 5, championships: 0 };
    const champ = { goals: 1, championships: 2 };
    expect(records.playerLeaders([scorer, champ]).topPlayer).toBe(champ);
    expect(records.playerLeaders([scorer, { goals: 1 }]).topPlayer).toBe(scorer);
  });
});

describe("records overview response", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function overviewApp(playerRows: Rec[] | Error) {
    const teams = [team("t1", { manager: "u1", treasury: 10 }), team("t2", { manager: "gone" }), team("t3", { manager: "u3" })];
    const globals = [
      rec("g1", { team: "t1", championships: 2, wins: 5, played: 6, goals_for: 9, goals_against: 3, shootout_wins: 1 }),
      rec("g2", { team: "t2", championships: 0, wins: 1, played: 6, goals_for: 4, goals_against: 2, shootout_wins: 3 }),
    ];
    const query = {
      andWhere: () => query,
      orderBy: () => query,
      limit: () => query,
      offset: () => query,
      all: (rows: Rec[]) => {
        if (playerRows instanceof Error) throw playerRows;
        rows.push(...playerRows);
      },
    };
    return {
      findRecordsByFilter: vi.fn((collection: string) => {
        if (collection === "proball_teams") return teams;
        if (collection === "global_team_records") return globals;
        if (collection === "shared_tournaments") throw new Error("no tournaments table");
        return [];
      }),
      findRecordById: vi.fn((_collection: string, id: string) => {
        if (id === "gone") throw new Error("not found");
        return rec(id, { display_name: id === "u1" ? "Ada" : "" });
      }),
      countRecords: vi.fn(() => 0),
      recordQuery: vi.fn(() => query),
    };
  }

  it("ranks teams and players and names managers, keeping the key order", () => {
    vi.stubGlobal("arrayOf", () => []);
    vi.stubGlobal("Record", function Record() {});
    const players = [
      rec("p1", { player: "x", player_name: "X", team: "t1", goals: 4, yellow_cards: 1, championships: 0 }),
      rec("p2", { player: "y", player_name: "Y", team: "t2", goals: 2, red_cards: 1, championships: 1 }),
    ];
    const app = overviewApp(players);
    const result = records.recordsOverview(app);

    expect(Object.keys(result)).toEqual(["currentTournament", "completedTournaments", "highlights", "recentChampions", "teams"]);
    expect(Object.keys(result.highlights)).toEqual([
      "mostChampionships", "mostWins", "mostGoals", "bestDefence", "mostShootoutWins",
      "mostSuccessfulPlayer", "leadingScorer", "mostCarded",
    ]);
    expect(result.currentTournament).toBeNull();
    expect(result.teams.map((t) => t.managerName)).toEqual(["Ada", "Manager", "Manager"]);
    expect(result.highlights.mostChampionships?.id).toBe("t1");
    expect(result.highlights.bestDefence?.id).toBe("t2");
    expect(result.highlights.mostShootoutWins?.id).toBe("t2");
    expect(result.highlights.leadingScorer?.playerId).toBe("x");
    expect(result.highlights.mostCarded?.playerId).toBe("y");
    expect(result.highlights.mostSuccessfulPlayer?.playerId).toBe("y");
  });

  it("leaves player highlights empty when player records cannot be read", () => {
    vi.stubGlobal("arrayOf", () => []);
    vi.stubGlobal("Record", function Record() {});
    const result = records.recordsOverview(overviewApp(new Error("no player table")));
    expect(result.highlights.leadingScorer).toBeNull();
    expect(result.highlights.mostSuccessfulPlayer).toBeNull();
    expect(result.highlights.mostCarded).toBeNull();
    expect(result.teams).toHaveLength(3);
  });
});
