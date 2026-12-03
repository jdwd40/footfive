/**
 * #244: exact-value checks for the #208 break builders. The engine-driven tests in breaks.test.ts prove the summary agrees with the
 * published statistics; these pin the values those properties leave open (positions, ratings, ordering, flags and the guards), so a
 * changed operator or constant in breaks.ts fails a test (mutation testing found them unpinned).
 */
import { describe, expect, it } from "vitest";
import type { LineupPlayer, MatchEvent } from "../lib/pocketbase";
import { breakCard, breakSummary, CARD_MS, formation, goalsOf, playerLine, shotMap, SUMMARY_DELAY_MS, topPlayers, type TopPlayer } from "./breaks";

const st = { sc: [0, 0], x: [[0, 0], [0, 0]] } as unknown as MatchEvent["st"];
const e = (seq: number, t: string, more: Partial<MatchEvent> = {}): MatchEvent => ({ seq, at: seq * 1000, t, min: seq, text: "", st, ...more });

describe("shot map values", () => {
  it("puts a penalty on the spot, from the taker's side, as a penalty and never a header", () => {
    expect(shotMap([e(1, "penalty_goal", { side: "home", p: "H. Nine" }), e(2, "penalty_saved", { side: "away", p: "A. Ten" })])).toEqual([
      { seq: 1, side: "home", x: 89, y: 32, result: "goal", p: "H. Nine", min: 1, header: false, pen: true },
      { seq: 2, side: "away", x: 11, y: 32, result: "save", p: "A. Ten", min: 2, header: false, pen: true },
    ]);
  });

  it("keeps an open-play attempt's position and header flag, and it is not a penalty", () => {
    const map = shotMap([
      e(1, "shot", { side: "home", p: "H. Nine", chain: 1, ball: [84, 22], header: 1 }),
      e(2, "miss", { side: "home", chain: 1 }),
      e(3, "shot", { side: "away", p: "A. Ten", chain: 3, ball: [18, 40] }),
      e(4, "woodwork", { side: "away", chain: 3 }),
    ]);
    expect(map).toEqual([
      { seq: 1, side: "home", x: 84, y: 22, result: "miss", p: "H. Nine", min: 1, header: true, pen: false },
      { seq: 3, side: "away", x: 18, y: 40, result: "woodwork", p: "A. Ten", min: 3, header: false, pen: false },
    ]);
  });

  it("needs the shot's side, chain and position, and takes the first real result in that chain", () => {
    const ev = [
      e(1, "shot", { p: "Nobody", chain: 1, ball: [80, 30] }), // no side
      e(2, "save", { side: "away", chain: 1 }),
      e(3, "shot", { side: "home", p: "No Chain", ball: [80, 30] }), // no chain
      e(4, "save", { side: "away" }),
      e(5, "shot", { side: "home", p: "No Ball", chain: 5 }), // no position
      e(6, "save", { side: "away", chain: 5 }),
      e(7, "shot", { side: "home", p: "H. Nine", chain: 7, ball: [90, 32] }),
      e(8, "pass", { side: "home", chain: 7 }), // same chain, not a result
      e(9, "save", { side: "away", chain: 99 }), // a result, another chain
      e(10, "miss", { side: "home", chain: 7, cos: 1 }), // cosmetic
      e(11, "block", { side: "away", chain: 7 }),
      e(12, "goal", { side: "home", chain: 7 }), // after the result: not this shot's
    ];
    expect(shotMap(ev).map((s) => [s.p, s.result])).toEqual([["H. Nine", "block"]]);
  });
});

describe("top player values", () => {
  const ev = (t: string, side: "home" | "away", p: string | undefined, seq: number, more: Partial<MatchEvent> = {}) => e(seq, t, { side, p, ...more });
  const zero = { goals: 0, shots: 0, onTarget: 0, saves: 0, blocks: 0, won: 0, cards: 0 };

  it("counts each kind of contribution once and rates it with the published weights", () => {
    const top = topPlayers(
      [
        ev("shot", "home", "H. Nine", 1, { chain: 1, ball: [85, 30] }),
        ev("goal", "home", "H. Nine", 2, { chain: 1 }),
        ev("shot", "home", "H. Nine", 3, { chain: 3, ball: [85, 30] }),
        ev("save", "away", "A. Keeper", 4, { chain: 3 }),
        ev("shot", "home", "H. Nine", 5, { chain: 5, ball: [85, 30] }),
        ev("miss", "home", "H. Nine", 6, { chain: 5 }),
        ev("tackle", "away", "A. Back", 7),
        ev("interception", "away", "A. Back", 8),
        ev("block", "away", "A. Back", 9),
        ev("yellow_card", "home", "H. Nine", 10),
        ev("red_card", "away", "A. Keeper", 11),
      ],
      5,
    );
    // H. Nine: 1 goal ×5, 2 on target ×1.5, 1 off target ×0.5, a yellow −1 = 7.5.
    expect(top[0]).toEqual({ side: "home", name: "H. Nine", rating: 7.5, ...zero, goals: 1, shots: 3, onTarget: 2, cards: 1 });
    // A. Back: a block 1, two balls won ×0.3 = 1.6.
    expect(top[1]).toEqual({ side: "away", name: "A. Back", rating: 1.6, ...zero, blocks: 1, won: 2 });
    // A. Keeper: one save 1.5, a red card −3: below zero, left out.
    expect(top).toHaveLength(2);
  });

  it("ignores an event with no player or no side", () => {
    expect(topPlayers([ev("save", "home", undefined, 1), e(2, "save", { p: "Sideless" })])).toEqual([]);
  });

  it("orders by rating, then goals, then name", () => {
    const shot = (p: string, seq: number, result: string) => [ev("shot", "home", p, seq, { chain: seq, ball: [85, 30] }), ev(result, "home", p, seq + 0.5, { chain: seq })];
    const top = topPlayers(
      [
        ...shot("Zed", 1, "goal"), // 5 + 1.5 = 6.5, one goal
        ...[2, 3, 4, 5, 6].map((s) => ev("block", "home", "Ann", s)), // 5 blocks
        ev("save", "home", "Ann", 7), // + 1.5 = 6.5, no goal
        ...shot("Bob", 8, "goal"), // 6.5, one goal: level with Zed, before him by name
        ...[9, 10, 11].map((s) => ev("block", "away", "Low", s)), // 3
      ],
      4,
    );
    expect(top.map((p) => [p.name, p.rating])).toEqual([
      ["Bob", 6.5],
      ["Zed", 6.5],
      ["Ann", 6.5],
      ["Low", 3],
    ]);
  });

  it("describes a player without repeating what the goals already say", () => {
    const p = (o: Partial<TopPlayer>): TopPlayer => ({ side: "home", name: "X", rating: 1, ...zero, ...o });
    expect(playerLine(p({ goals: 1, shots: 1, onTarget: 1 }))).toBe("1 goal · 1 shot");
    expect(playerLine(p({ goals: 1, shots: 2, onTarget: 2 }))).toBe("1 goal · 2 shots (2 on target)");
    expect(playerLine(p({ won: 1 }))).toBe("1 ball won");
    expect(playerLine(p({ won: 2, blocks: 2 }))).toBe("2 blocks · 2 balls won");
  });
});

describe("goal values", () => {
  it("marks a penalty goal as a penalty and an open-play goal as not, with the score each made", () => {
    const sc = (h: number, a: number) => ({ ...st, sc: [h, a] }) as MatchEvent["st"];
    expect(goalsOf([e(1, "goal", { side: "home", p: "H. Nine", st: sc(1, 0) }), e(2, "penalty_goal", { side: "away", p: "A. Ten", st: sc(1, 1) })])).toEqual([
      { seq: 1, side: "home", p: "H. Nine", min: 1, pen: false, score: [1, 0] },
      { seq: 2, side: "away", p: "A. Ten", min: 2, pen: true, score: [1, 1] },
    ]);
  });
});

describe("break summary boundary", () => {
  it("is none when the playhead is past the break: only the break's own seq gets its summary", () => {
    const ev = [e(1, "kickoff"), e(2, "half_time"), e(4, "kickoff")];
    expect(breakSummary(ev, 2)).toMatchObject({ kind: "ht", seq: 2 });
    expect(breakSummary(ev, 3)).toBeNull(); // the last event at or before seq 3 is the break, but seq 3 is not the break
    expect(breakSummary([], 2)).toBeNull();
  });
});

describe("full-time card cycle", () => {
  it("steps one card per CARD_MS and wraps after the fourth", () => {
    const ft = e(9, "match_end", { at: 0 });
    const page = (n: number) => breakCard(ft, SUMMARY_DELAY_MS + n * CARD_MS + 1)?.page;
    expect([0, 1, 2, 3, 4, 5].map(page)).toEqual([0, 1, 2, 3, 0, 1]);
  });
});

describe("formation values", () => {
  const pl = (name: string, role: string, starter = true): LineupPlayer => ({ name, no: 1, role, starter }) as LineupPlayer;
  const xy = (list: LineupPlayer[], side: "home" | "away" = "home") => formation(list, side).map((s) => [s.p.name, s.x, s.y]);

  it("lays four outfield starters in two lines of two, keeper first", () => {
    expect(xy([pl("K", "gk"), pl("D1", "def"), pl("D2", "def"), pl("M", "mid"), pl("A", "att")])).toEqual([
      ["K", 6, 32],
      ["D1", 19, 20],
      ["D2", 19, 44],
      ["M", 41, 20],
      ["A", 41, 44],
    ]);
  });

  it("centres a lone player in a line, and a single line sits at x = 28", () => {
    expect(xy([pl("K", "gk"), pl("D1", "def"), pl("D2", "def"), pl("A", "att")])).toEqual([
      ["K", 6, 32],
      ["D1", 19, 20],
      ["D2", 19, 44],
      ["A", 41, 32],
    ]);
    expect(xy([pl("K", "gk"), pl("A", "att")])).toEqual([
      ["K", 6, 32],
      ["A", 28, 32],
    ]);
    expect(xy([pl("K", "gk"), pl("A", "att"), pl("D", "def")], "away")).toEqual([
      ["K", 94, 32],
      ["D", 72, 20],
      ["A", 72, 44],
    ]);
  });

  it("spreads three lines evenly between x = 19 and x = 41", () => {
    const six = ["D1", "D2", "U1", "U2", "A1", "A2"].map((n) => pl(n, n[0] === "D" ? "def" : n[0] === "U" ? "util" : "att"));
    expect(xy([pl("K", "gk"), ...six]).map(([n, x]) => [n, x])).toEqual([
      ["K", 6],
      ["D1", 19],
      ["D2", 19],
      ["U1", 30],
      ["U2", 30],
      ["A1", 41],
      ["A2", 41],
    ]);
  });

  it("orders defenders, utility and unknown roles, midfielders, then attackers, whatever the list order", () => {
    const names = (list: LineupPlayer[]) => formation(list, "home").map((s) => s.p.name);
    expect(names([pl("K", "gk"), pl("U", "util"), pl("A", "att"), pl("M", "mid"), pl("D", "def")])).toEqual(["K", "D", "U", "M", "A"]);
    expect(names([pl("K", "gk"), pl("M", "mid"), pl("X", "wing"), pl("D", "def")])).toEqual(["K", "D", "X", "M"]);
    // An unknown role ranks with utility (1): after a defender and before a midfielder, from either side of the comparison.
    for (const order of [["X", "D"], ["D", "X"], ["X", "M"], ["M", "X"]]) {
      const role = (n: string) => (n === "X" ? "wing" : n === "D" ? "def" : "mid");
      const got = names([pl("K", "gk"), ...order.map((n) => pl(n, role(n)))]).slice(1);
      expect(got, order.join()).toEqual(order.includes("D") ? ["D", "X"] : ["X", "M"]);
    }
    // Level with utility, an unknown role keeps its place in the list.
    expect(names([pl("K", "gk"), pl("U", "util"), pl("X", "wing")])).toEqual(["K", "U", "X"]);
    expect(names([pl("K", "gk"), pl("X", "wing"), pl("U", "util")])).toEqual(["K", "X", "U"]);
  });

  it("puts the first starter in goal when no keeper is named, and skips substitutes", () => {
    expect(formation([pl("S", "gk", false), pl("First", "def"), pl("Second", "att")], "home").map((s) => s.p.name)).toEqual(["First", "Second"]);
  });
});
