import { createRequire } from "node:module";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { penRefSpot, sample, sampleN, sceneFor, short, type Pt, type Scene } from "./scenes";
import type { MatchEvent } from "../lib/pocketbase";
import { FALLBACK_TIMING } from "./timing";

const require = createRequire(import.meta.url);
const lib = (f: string) => require(path.resolve(__dirname, "../../pocketbase/pb_hooks/lib/" + f));
const eng = lib("matchEngine.js");
const { TEAMS } = lib("teams.js");
const { defaultStarters } = lib("tournament.js");

function team(i: number) {
  const t = TEAMS[i];
  return { id: t.slug, name: t.name, abbr: t.abbreviation, grade: t.grade, players: defaultStarters(t.players) };
}

/** All published events of several full simulated matches. */
// 120 matches: the shootout-badge test below needs a wide shootout miss, which the
// engine produces only every few dozen kicks — 40 matches may not roll one. (#218's extra
// draws moved the first one in this seed set to match 138: that test adds matches 120–139.)
function events(n = 120, from = 0): MatchEvent[][] {
  const out: MatchEvent[][] = [];
  for (let i = from; i < from + n; i++) {
    const st = eng.createMatch({ fixtureId: "f" + i, seed: 1000 + i, kickoffAt: 0, home: team(i % 16), away: team((i * 7 + 3) % 16), timing: eng.buildTiming(1000, 1) });
    out.push(eng.advanceTo(st, 1e12));
  }
  return out;
}

const inMouth = (y: number) => y >= 27.5 && y <= 36.5;
const end = (s: Scene): Pt => s.ball[s.ball.length - 1];
/** #234: the canonical goal line a set piece is taken at: the awarded side's attacked goal in-match, always x=100 in a shootout. */
const SET_PIECE = new Set(["penalty_awarded", "penalty_setup", "shootout_start", "shootout_setup", "penalty_goal", "penalty_saved", "penalty_missed", "penalty_woodwork", "shootout_kick", "shootout_end"]);
const setPieceGoal = (e: MatchEvent) => (e.t.startsWith("shootout") || e.side !== "away" ? 100 : 0);

describe("highlight scenes agree with the simulation", () => {
  const matches = events();
  const all = matches.flat();

  it("every goal scene ends with the ball in the net of the attacked goal", () => {
    let prev: Pt = [50, 32];
    let n = 0;
    for (const m of matches) {
      for (const e of m) {
        const s = sceneFor(e, prev, 15000);
        if (s) prev = end(s);
        if (!s || (e.t !== "goal" && e.t !== "penalty_goal")) continue;
        n++;
        const [x, y] = end(s);
        if (e.side === "home") expect(x).toBeGreaterThanOrEqual(100);
        else expect(x).toBeLessThanOrEqual(0);
        expect(inMouth(y)).toBe(true);
        expect(s.flash).toBe("goal");
      }
    }
    expect(n).toBeGreaterThan(20);
  });

  it("every scene starts where the previous one ended: no teleports between scenes", () => {
    let n = 0;
    for (const m of matches) {
      let prev: Pt = [50, 32];
      for (const e of m) {
        const s = sceneFor(e, prev, 15000);
        if (!s) continue; // idle scenes hold the ball where it was
        expect(s.ball[0], `${e.t} #${e.seq}`).toEqual(prev);
        prev = end(s);
        n++;
      }
    }
    expect(n).toBeGreaterThan(5000);
    // Restart after a failed penalty clears to the engine's spot near the end, not the centre.
    const penRestart = all.find((e, i) => e.t === "restart" && e.ball?.[0] !== 50 && all[i - 1]?.t !== "celebration")!;
    expect(end(sceneFor(penRestart, [7, 24], 15000)!)).toEqual(penRestart.ball);
  });

  it("every result scene names its impact point, and the ball passes through it", () => {
    let n = 0;
    for (const m of matches) {
      let prev: Pt = [50, 32];
      for (const e of m) {
        const s = sceneFor(e, prev, 15000);
        if (!s) continue;
        prev = end(s);
        if (!s.flash) {
          expect(s.impact, `${e.t} #${e.seq}`).toBeUndefined();
          continue;
        }
        n++;
        const [ix, iy] = s.impact!;
        let best = Infinity;
        for (let t = 0; t <= 1.0001; t += 0.001) { // #106: the ball keeps its speed through a moving keyframe, so sample finely
          const [x, y] = sample(s.ball, t);
          best = Math.min(best, Math.hypot(x - ix, y - iy));
        }
        expect(best, `${e.t} #${e.seq}`).toBeLessThan(0.05);
        if (s.flash === "goal" && e.t !== "celebration") expect(Math.abs(ix - (e.t === "shootout_kick" ? 100 : e.side === "home" ? 100 : 0))).toBeLessThanOrEqual(2);
      }
    }
    expect(n).toBeGreaterThan(200);
  });

  it("saved, missed, blocked and woodwork shots never cross the goal line inside the mouth", () => {
    let n = 0;
    for (const e of all) {
      if (!["save", "miss", "block", "woodwork", "penalty_saved", "penalty_missed", "penalty_woodwork"].includes(e.t)) continue;
      const s = sceneFor(e, [70, 32], 15000)!;
      expect(s).toBeTruthy();
      n++;
      // attacking side for shot results: save/block events are credited to the defending side
      const atk = e.t === "save" || e.t === "block" ? (e.side === "home" ? "away" : "home") : e.side;
      for (let t = 0; t <= 1.0001; t += 0.02) {
        const [x, y] = sample(s.ball, t);
        const behind = atk === "home" ? x > 100.5 : x < -0.5;
        if (behind) expect(inMouth(y) && sampleN(s.ballHeight, t) < 0.3).toBe(false);
      }
    }
    expect(n).toBeGreaterThan(50);
  });

  it("shootout kicks are taken at one end and follow the engine's outcome", () => {
    const kicks = all.filter((e) => e.t === "shootout_kick");
    expect(kicks.length).toBeGreaterThan(5);
    for (const e of kicks) {
      const s = sceneFor(e, [50, 32], 15000)!;
      const outcome = e.pen!.outcome;
      const [x, y] = end(s);
      expect(s.ball[1][0]).toBe(89); // spot at the x=100 end for both teams
      if (outcome === "goal") expect(x > 100 && inMouth(y)).toBe(true);
      else expect(x > 100 && inMouth(y) && sampleN(s.ballHeight, 1) < 0.3).toBe(false);
    }
  });

  it("goal scenes are announced with the score change (same event)", () => {
    for (const m of matches) {
      let sc = [0, 0];
      for (const e of m) {
        if (e.t === "goal" || e.t === "penalty_goal") {
          const i = e.side === "home" ? 0 : 1;
          expect(e.st.sc[i]).toBe(sc[i] + 1);
          expect(e.text).toMatch(/GOAL|PENALTY SCORED/);
        } else expect(e.st.sc).toEqual(sc);
        sc = e.st.sc;
      }
    }
  });

  it("a shot's snapshot never reveals its outcome: on-target counts only on the goal/save", () => {
    let shots = 0;
    for (const m of matches) {
      let prev = [[0, 0], [0, 0]];
      for (const e of m) {
        const i = e.side === "home" ? 0 : 1;
        const sot = [e.st.x[0][1], e.st.x[1][1]];
        if (e.t === "shot") {
          expect(sot, `shot #${e.seq}`).toEqual([prev[0][1], prev[1][1]]);
          shots++;
        } else if (e.t === "goal" || e.t === "penalty_goal" || e.t === "penalty_saved") expect(sot[i], `${e.t} #${e.seq}`).toBe(prev[i][1] + 1);
        else if (e.t === "save") expect(sot[1 - i], `save #${e.seq}`).toBe(prev[1 - i][1] + 1); // save is credited to the defending side
        else expect(sot, `${e.t} #${e.seq}`).toEqual([prev[0][1], prev[1][1]]);
        prev = e.st.x.map((r) => [r[0], r[1]]);
      }
    }
    expect(shots).toBeGreaterThan(100);
  });

  it("the event after a save, miss, woodwork or card waits resultHoldMs so the client can show it", () => {
    const hold = eng.buildTiming(1000, 1).resultHoldMs as number;
    expect(hold).toBe(1200);
    const held = new Set(["miss", "woodwork", "save", "yellow_card", "red_card"]); // blocks deliberately play on
    let n = 0;
    for (const m of matches)
      for (let i = 0; i + 1 < m.length; i++)
        if (held.has(m[i].t) && !m[i].loose) { // #219: a loose save plays on into its rebound (reboundsCounters.test.ts)
          n++;
          expect(m[i + 1].at - m[i].at, `${m[i].t} → ${m[i + 1].t}`).toBeGreaterThanOrEqual(hold);
          // the hold shifts the whole schedule: the event after next must not collapse onto the next
          if (i + 2 < m.length && m[i + 2].min === m[i + 1].min) expect(m[i + 2].at, `${m[i + 1].t} → ${m[i + 2].t}`).toBeGreaterThan(m[i + 1].at);
        }
    expect(n).toBeGreaterThan(50);
  });

  it("a block bounces straight back into play — no resultHoldMs pause", () => {
    const hold = eng.buildTiming(1000, 1).resultHoldMs as number;
    let n = 0;
    for (const m of matches)
      for (let i = 0; i + 1 < m.length; i++)
        if (m[i].t === "block" && m[i + 1].t === "bounce") {
          n++;
          expect(m[i + 1].at - m[i].at, `block → bounce`).toBeLessThan(hold);
        }
    expect(n).toBeGreaterThan(20);
  });

  it("the first play after a kick-off / period restart waits kickoffHoldMs (announcement + walk-on)", () => {
    const hold = eng.buildTiming(1000, 1).kickoffHoldMs as number;
    expect(hold).toBe(4000);
    const starts = new Set(["kickoff", "second_half", "extra_time", "et_second_half"]);
    let n = 0;
    for (const m of matches)
      for (let i = 0; i + 1 < m.length; i++)
        if (starts.has(m[i].t)) {
          n++;
          expect(m[i + 1].at - m[i].at, `${m[i].t} → ${m[i + 1].t}`).toBeGreaterThanOrEqual(hold);
        }
    expect(n).toBeGreaterThanOrEqual(matches.length * 2);
  });

  it("never emits corners; bounces sit on a side board; every miss bounces back in", () => {
    expect(all.filter((e) => e.t === "corner")).toHaveLength(0);
    const b = all.filter((e) => e.t === "bounce");
    expect(b.length).toBeGreaterThan(0);
    for (const e of b) {
      const hit = e.from as [number, number]; // the wall the ball came off
      expect(hit[1] === 0 || hit[1] === 64 || hit[0] === 0 || hit[0] === 100).toBe(true);
    }
    let misses = 0;
    for (const m of matches) {
      m.forEach((e, i) => {
        if (e.t !== "miss") return;
        misses++;
        expect(m[i + 1]?.t, `miss #${e.seq}`).toBe("bounce");
      });
    }
    expect(misses).toBeGreaterThan(20);
  });

  it("scene length follows the match pace; goals stay watchable", () => {
    const pass = all.find((e) => e.t === "pass")!;
    const goal = all.find((e) => e.t === "goal")!;
    expect(sceneFor(pass, [50, 32], 15000)!.ms).toBe(1500);
    expect(sceneFor(pass, [50, 32], 8000)!.ms).toBeLessThanOrEqual(900);
    expect(sceneFor(goal, [50, 32], 8000)!.ms).toBeGreaterThanOrEqual(2400);
    expect(sceneFor(goal, [50, 32], 1000)!.ms).toBe(2400); // k floors at 0.15 and goals at 2400
    expect(sceneFor(goal, [50, 32], 15000)!.ms).toBe(3800);
    const cel = all.find((e) => e.t === "celebration")!;
    expect(sceneFor(cel, [102, 32], 15000)!.ms).toBe(2600); // the GOOOAL banner's life: never under 2.6 s
    expect(sceneFor(cel, [102, 32], 1000)!.ms).toBe(2600);
  });

  it("penalties name the attacked end; the kick keeps its secret until the strike", () => {
    const kicks = all.filter((e) => e.t === "shootout_kick");
    for (const e of kicks.slice(0, 10)) {
      const s = sceneFor(e, [50, 32], 15000)!;
      expect(s.setPieceGoal).toBe(100);
      expect(s.flashAt).toBe(0.75);
      // Ball still on the spot and keeper still central at half-time: nothing gives the outcome away.
      expect(sample(s.ball, 0.5)).toEqual([89, 32]);
      expect(sample(s.actors.find((a) => a.keeper)!.path, 0.5)[1]).toBe(32);
      const [x] = end(s);
      if (e.pen!.outcome === "goal") expect(x).toBeGreaterThan(100);
    }
    const awayPen = all.find((e) => e.t === "penalty_awarded" && e.side === "away")!;
    expect(sceneFor(awayPen, [50, 32], 15000)!.setPieceGoal).toBe(0); // the away side attacks x=0
    const setup = all.find((e) => e.t === "shootout_setup")!;
    const ss = sceneFor(setup, [50, 32], 15000)!;
    expect(ss.setPieceGoal).toBe(100);
    expect(ss.pens).toEqual([setup.st.so!.h, setup.st.so!.a]);
    const so = all.find((e) => e.t === "shootout_end")!;
    expect(sceneFor(so, [50, 32], 15000)!.setPieceGoal).toBe(100);
    expect(sceneFor(all.find((e) => e.t === "pass")!, [50, 32], 15000)!.setPieceGoal).toBeUndefined();
  });

  it("every penalty and shootout scene names its canonical end, whatever the half; open play names none (#234)", () => {
    const seen = new Set<string>();
    for (const m of matches) {
      let prev: Pt = [50, 32];
      for (const e of m) {
        const s = sceneFor(e, prev, 15000);
        if (!s) continue;
        prev = end(s);
        if (!SET_PIECE.has(e.t)) {
          expect(s.setPieceGoal, `${e.t} #${e.seq}`).toBeUndefined();
          continue;
        }
        // Canonical coordinates never change with the half (Pitch reflects the drawing), so the end follows the side alone.
        expect(s.setPieceGoal, `${e.t} #${e.seq} ${e.side} ${e.st?.ph}`).toBe(setPieceGoal(e));
        seen.add(`${e.t.startsWith("shootout") ? "shootout" : e.side}:${e.st?.ph}`);
      }
    }
    // Both sides' penalties in both halves, and the shootout.
    for (const k of ["home:first_half", "away:first_half", "home:second_half", "away:second_half", "shootout:shootout"]) expect([...seen], k).toContain(k);
  });

  it.each(["foul", "yellow_card", "red_card"])("the %s referee approaches, stops near the offender and holds his position, including at pitch edges", (type) => {
    for (const at of [[1, 2], [50, 32], [99, 62]] as Pt[]) {
      const event = { ...all[0], t: type, side: "home" as const, p: "Offender", p2: undefined, ball: type === "foul" ? at : undefined };
      const original = JSON.stringify(event);
      const scene = sceneFor(event, at, 15000)!;
      const ref = scene.actors.find(a => a.side === "ref")!;
      const offender = scene.actors.find(a => a.id === "o")!;
      const end = sample(ref.path, 1);
      const player = sample(offender.path, 1);
      expect(Math.hypot(end[0] - player[0], end[1] - player[1])).toBeGreaterThanOrEqual(2);
      expect(Math.hypot(end[0] - player[0], end[1] - player[1])).toBeLessThanOrEqual(3);
      expect(sample(ref.path, 0)).not.toEqual(end);
      for (const p of [0.4, 0.6, 0.8, 1]) expect(sample(ref.path, p)).toEqual(end);
      expect(scene.ms).toBe(type === "foul" ? 1500 : 2200); // existing scene timing
      expect(scene.ball).toEqual([at, at]);
      expect(JSON.stringify(event)).toBe(original);
    }
  });

  it("setup scenes fill the engine's wait for the kick: taker places, walks back and settles; keeper bounces; the ref jogs in", () => {
    const setup = all.find((e) => e.t === "shootout_setup")!;
    const penSetup = all.find((e) => e.t === "penalty_setup")!;
    expect(sceneFor(setup, [50, 32], 15000)!.ms).toBe(6500); // fallback shootoutRevealMs (#235: the engine's 6.5 s setup-to-kick), whatever the pace
    expect(sceneFor(setup, [50, 32], 1000)!.ms).toBe(6500);
    expect(sceneFor(penSetup, [50, 32], 15000)!.ms).toBe(5000); // fallback penSetupMs
    // #235: the published timing wins over the fallback.
    const pub = { ...FALLBACK_TIMING, shootoutRevealMs: 3250, penSetupMs: 2500 };
    expect(sceneFor(setup, [50, 32], 15000, undefined, 0, undefined, pub)!.ms).toBe(3250);
    expect(sceneFor(penSetup, [50, 32], 15000, undefined, 0, undefined, pub)!.ms).toBe(2500);
    const s = sceneFor(setup, [50, 32], 15000)!;
    const at = (id: string, t: number) => sample(s.actors.find((a) => a.id === id)!.path, t);
    expect(sample(s.ball, 0.2)).toEqual([89, 32]); // ball placed by 20 % and left there
    expect(sample(s.ball, 0.9)).toEqual([89, 32]);
    expect(at("taker", 0.3)).not.toEqual(at("taker", 0.6)); // walking back
    expect(Math.hypot(...(at("taker", 0.6).map((v, i) => v - at("taker", 0.95)[i]) as [number, number]))).toBeLessThan(0.7); // settled, breathing only
    expect(Math.abs(at("taker", 0.6)[0] - 89)).toBeGreaterThan(4); // six back from the spot
    const gkY = [0.1, 0.3, 0.5, 0.7, 0.9].map((t) => at("gk", t)[1]);
    expect(Math.max(...gkY) - Math.min(...gkY)).toBeGreaterThan(1.5); // bouncing on the line
    expect(s.actors.some((a) => a.side === "ref")).toBe(true);
    expect(at("ref", 0)).toEqual(penRefSpot("home")); // already on his spot: smoothing walks him there, then he holds still
    expect(at("ref", 0.5)).toEqual(at("ref", 1));
    expect(s.impact).toEqual([89, 32]);
  });

  it("penalties: the referee holds one spot beside the box through setup, run-up, strike and result — never on the ball path, in the goal mouth or on the spot", () => {
    const pens = all.filter((e) => ["penalty_setup", "shootout_setup", "penalty_goal", "penalty_saved", "penalty_missed", "penalty_woodwork", "shootout_kick", "shootout_end"].includes(e.t));
    expect(pens.length).toBeGreaterThan(30);
    for (const e of pens) {
      const s = sceneFor(e, [50, 32], 15000)!;
      const ref = s.actors.find((a) => a.side === "ref")!;
      expect(ref, `${e.t} #${e.seq}`).toBeTruthy();
      const g = e.t.startsWith("shootout") ? "home" : e.side!;
      const spot = penRefSpot(g);
      for (const t of [0, 0.25, 0.5, 0.75, 1]) expect(sample(ref.path, t), `${e.t} #${e.seq} t=${t}`).toEqual(spot);
      const line = g === "home" ? 100 : 0;
      const penSpot = g === "home" ? 89 : 11;
      expect(Math.abs(spot[1] - 32)).toBeGreaterThanOrEqual(8); // off the spot→goal line and the mouth (y 28..36)
      expect(Math.abs(spot[0] - line)).toBeGreaterThanOrEqual(12); // not in the goal area
      expect(Math.hypot(spot[0] - penSpot, spot[1] - 32)).toBeGreaterThan(9); // clear of the spot and the run-up
      // At the set piece's own end, beside the box (16.5 deep, y 12..52), so he is seen holding still by the kick.
      expect(s.setPieceGoal).toBe(line);
      expect(Math.abs(spot[0] - line), `${e.t} at its end`).toBeLessThanOrEqual(16.5);
      expect(spot[1] >= 12 && spot[1] <= 52, `${e.t} beside the box`).toBe(true);
      // Ball never comes within 4 of him.
      for (let t = 0; t <= 1.0001; t += 0.02) expect(Math.hypot(...(sample(s.ball, t).map((v, i) => v - spot[i]) as [number, number])), `${e.t} #${e.seq} ball`).toBeGreaterThan(4);
    }
    // The award runs him in to point to the spot, then he backs off to that same spot before the walk-up.
    const award = all.find((e) => e.t === "penalty_awarded")!;
    const a = sceneFor(award, [50, 32], 15000)!;
    const ref = a.actors.find((x) => x.side === "ref")!;
    expect(sample(ref.path, 1)).toEqual(penRefSpot(award.side!));
    expect(Math.hypot(...(sample(ref.path, 0.57).map((v, i) => v - a.impact![i]) as [number, number]))).toBeLessThan(6); // pointing at the spot
  });

  it("result badges are concrete: blocks flash BLOCKED, wide misses WIDE, high ones OVER; in-match and shootout alike", () => {
    const flashes = new Map<string, Set<string>>();
    for (const e of [...all, ...events(20, 120).flat()]) {
      const s = sceneFor(e, [70, 32], 15000);
      if (!s?.flash) continue;
      if (!flashes.has(e.t)) flashes.set(e.t, new Set());
      flashes.get(e.t)!.add(s.flash);
    }
    expect(flashes.get("block")).toEqual(new Set(["block"]));
    expect(flashes.get("miss")).toEqual(new Set(["miss", "over"]));
    expect(flashes.get("save")).toEqual(new Set(["save"]));
    expect(flashes.get("woodwork")).toEqual(new Set(["wood"]));
    const so = flashes.get("shootout_kick")!;
    expect(so.has("goal") && so.has("save") && so.has("miss")).toBe(true);
    for (const f of so) expect(["goal", "save", "miss", "over", "wood"]).toContain(f);
    for (const e of all.filter((e) => e.t === "miss")) expect(sceneFor(e, [70, 32], 15000)!.flash).toBe((e as MatchEvent & { high?: number }).high ? "over" : "miss");
  }, 30_000);

  it("failed attacks resolve possession on screen: the blocker ends on the loose ball, the keeper ends with a save or a woodwork rebound", () => {
    let n = 0;
    for (const e of all) {
      if (!["block", "save", "woodwork"].includes(e.t) || e.loose) continue; // #219: a loose ball goes to the rebound's taker (reboundsCounters.test.ts)
      const s = sceneFor(e, [70, 32], 15000)!;
      const who = e.t === "block" ? s.actors.find((a) => a.id === "b")! : s.actors.find((a) => a.keeper)!;
      const [bx, by] = end(s);
      const [px, py] = sample(who.path, 1);
      expect(Math.hypot(bx - px, by - py), `${e.t} #${e.seq}`).toBeLessThan(1.5);
      n++;
    }
    expect(n).toBeGreaterThan(100);
  });

  it("every turnover is a contest for the ball, never a clearance: the old side is on it where it was left (a keeper deep in his box plays it out), the named player wins it, and it ends on the engine's spot", () => {
    let n = 0;
    let keeper = 0;
    const d = (a: Pt, b: Pt) => Math.hypot(a[0] - b[0], a[1] - b[1]);
    for (const m of matches) {
      let bs: string | null = "home";
      for (const e of m) {
        const s = sceneFor(e, (e.from as Pt) ?? [50, 32], 15000);
        // The engine's flag matches an independent possession trace: a side's first touch after the other side had the ball.
        if (e.t === "build_up" || (e.t === "pass" && !e.chain && m[m.indexOf(e) - 1]?.t !== "pass")) expect(!!e.turn, `${e.t} #${e.seq}`).toBe(!!bs && bs !== e.side);
        if (e.ball && e.side && !["foul", "yellow_card", "red_card", "shot", "penalty_awarded", "penalty_setup", "penalty_goal", "penalty_saved", "penalty_missed", "penalty_woodwork", "goal", "celebration"].includes(e.t)) bs = ["miss", "woodwork"].includes(e.t) ? (e.side === "home" ? "away" : "home") : e.side;
        if (e.t === "restart") bs = e.side!;
        if (["kickoff"].includes(e.t)) bs = "home";
        if (["second_half", "extra_time", "et_second_half"].includes(e.t)) bs = null;
        if (!s || !e.turn) continue;
        n++;
        expect(s.actors.find((a) => a.id === "clear"), `${e.t} #${e.seq}`).toBeUndefined(); // no clearance exit
        expect(Math.max(...(s.ballHeight ?? [0]))).toBeLessThanOrEqual(0.3); // played or carried, never lofted clear
        const lost = s.actors.find((a) => a.id === "lost")!;
        expect(lost.side).not.toBe(e.side);
        expect(d(lost.path[0], e.from as Pt), `${e.t} #${e.seq}`).toBeLessThanOrEqual(0.8 + 1e-9); // the old side is on the ball where it was left
        const inBox = e.side === "home" ? e.from![0] >= 85 : e.from![0] <= 15;
        expect(!!lost.keeper).toBe(inBox);
        if (inBox) keeper++;
        const p = s.actors.find((a) => a.id === "p")!;
        expect(p.side).toBe(e.side);
        expect(s.won).toBeGreaterThan(0);
        expect(s.won).toBeLessThan(1);
        expect(d(sample(p.path, 0), s.ball[0]), `${e.t} #${e.seq}`).toBeGreaterThan(4); // he closes in to win it...
        expect(d(sample(p.path, s.won!), sample(s.ball, s.won!)), `${e.t} #${e.seq}`).toBeLessThan(1.5); // ...and has it at `won`
        expect(s.ball[0]).toEqual(e.from);
        expect(end(s)).toEqual(e.ball);
      }
    }
    expect(n).toBeGreaterThan(100);
    expect(keeper).toBeGreaterThan(20);
    expect(n - keeper).toBeGreaterThan(50);
  });

  it("tackles and interceptions are a visible contest: the loser has the ball, the winner closes from goal-side, has it at `won` and keeps it — on the engine's spots", () => {
    const sides = new Set<string>();
    let n = 0;
    const d = (a: Pt, b: Pt) => Math.hypot(a[0] - b[0], a[1] - b[1]);
    for (const e of all) {
      if (e.t !== "tackle" && e.t !== "interception") continue;
      if (e.stop === "claim" || e.stop === "clear") continue; // #218: a keeper claim or clearance is its own scene (finalThirdStops.test.ts); a last-ditch tackle is a contest
      const s = sceneFor(e, e.from as Pt, 15000)!;
      const lost = s.actors.find((a) => a.id === "lost")!;
      const win = s.actors.find((a) => a.id === "win")!;
      expect(lost.side).not.toBe(e.side);
      expect(win.side).toBe(e.side);
      expect(d(sample(lost.path, 0), s.ball[0]), `${e.t} #${e.seq}`).toBeLessThan(1.5); // the loser is on the ball as the scene opens
      expect(d(sample(win.path, 0), s.ball[0]), `${e.t} #${e.seq}`).toBeGreaterThan(2); // the winner has to win it:
      expect(d(sample(win.path, 0), end(s)), `${e.t} #${e.seq}`).toBeGreaterThan(6); // a run in to the contest
      const ownGoal = e.side === "home" ? 0 : 100; // goal-side: he comes in from the side of his own goal
      expect(Math.abs(sample(win.path, 0)[0] - ownGoal)).toBeLessThanOrEqual(Math.abs(end(s)[0] - ownGoal) + 1e-9);
      expect(s.won).toBe(0.5);
      for (const t of [0.5, 0.75, 1]) expect(d(sample(win.path, t), sample(s.ball, t)), `${e.t} #${e.seq} t=${t}`).toBeLessThan(1.5);
      expect(s.flash ?? null).toBeNull(); // a cue, not a result
      expect(s.ball[0]).toEqual(e.from);
      expect(end(s)).toEqual(e.ball);
      sides.add(e.side!);
      n++;
    }
    expect([...sides].sort()).toEqual(["away", "home"]);
    expect(n).toBeGreaterThan(200);
  });

  it("the saving side's own distribution starts from the keeper's hands: his keeper launches it, never an outfielder standing on him", () => {
    let n = 0;
    for (const e of all) {
      if ((e.t !== "build_up" && e.t !== "pass") || e.turn || !e.from) continue;
      const own = e.side === "home" ? e.from[0] : 100 - e.from[0]; // distance of the ball from the passing side's own goal line
      if (own > 15) continue;
      n++;
      const s = sceneFor(e, e.from as Pt, 15000)!;
      const clear = s.actors.find((a) => a.id === "clear");
      expect(clear, `${e.t} #${e.seq}`).toBeTruthy();
      expect(clear!.side).toBe(e.side);
      expect(!!clear!.keeper).toBe(true);
      expect(clear!.path[0]).toEqual(e.from);
      for (const a of s.actors) if (a !== clear && a.side === e.side) expect(Math.hypot(a.path[0][0] - e.from[0], a.path[0][1] - e.from[1]), `${e.t} #${e.seq} ${a.id}`).toBeGreaterThan(3);
      expect(end(s)).toEqual(e.ball);
    }
    expect(n).toBeGreaterThan(50);
  });

  it("long dribbles are carried as authored by the engine (no client or engine re-routing): the carrier runs the whole progression with the ball", () => {
    // The engine's progression distances are base behaviour (pinned seed-for-seed in engine.test.ts); pace is a client
    // concern, so a long carry must still be the same player taking the ball from `from` to `ball`, not a through ball.
    const runs = all.filter((e) => e.t === "dribble");
    expect(runs.length).toBeGreaterThan(20);
    const long = runs.filter((e) => Math.hypot(e.ball![0] - e.from![0], e.ball![1] - e.from![1]) > 24);
    expect(long.length, "base engine produces carries over 24 units; this must not be converted away").toBeGreaterThan(0);
    for (const e of long) {
      expect(e.p2, `dribble #${e.seq}`).toBe(e.p);
      const s = sceneFor(e, e.from as Pt, 15000)!;
      const carrier = s.actors.find((a) => a.id === "p")!;
      expect(carrier.path[0]).toEqual(e.from);
      expect(carrier.path[carrier.path.length - 1]).toEqual(e.ball);
      expect(end(s)).toEqual(e.ball);
    }
  });

  it("a period restart kicks off from the centre: the first move of the half starts there, not where the last one died", () => {
    for (const m of matches)
      m.forEach((e, i) => {
        if (!["second_half", "extra_time", "et_second_half"].includes(e.t)) return;
        const next = m.slice(i + 1).find((x) => x.from);
        expect(next?.from, `${e.t} #${e.seq}`).toEqual([50, 32]);
      });
  });

  it("penalty_awarded fills the engine's 5 s award wait: fouled player down, ref runs in to point, offender walks off, taker moves", () => {
    const e = all.find((e) => e.t === "penalty_awarded")!;
    const s = sceneFor(e, [50, 32], 15000)!;
    expect(s.ms).toBeGreaterThanOrEqual(5000);
    expect(sceneFor(e, [50, 32], 1000)!.ms).toBe(s.ms); // pace-independent, like the setup
    const at = (id: string, t: number) => sample(s.actors.find((a) => a.id === id)!.path, t);
    expect(s.actors.some((a) => a.side === "ref")).toBe(true);
    expect(at("ref", 0.3)).not.toEqual(at("ref", 0.55)); // runs in to point
    expect(at("fouled", 0.2)).not.toEqual(at("fouled", 0.7)); // down, then up and on the spot
    expect(Math.hypot(...(at("off", 0.85).map((v, i) => v - at("off", 0.5)[i]) as [number, number]))).toBeGreaterThan(2); // walks away
    expect(s.actors.some((a) => a.keeper)).toBe(true);
    expect(Math.hypot(...(sample(s.ball, 1).map((v, i) => v - s.impact![i]) as [number, number]))).toBeLessThan(1e-9);
  });

  it("period markers get a banner-life scene whatever the pace — breaks last the engine's real break; the ball stays where it was", () => {
    const life: Record<string, number> = { half_time: 30000, end_of_normal_time: 20000, et_half_time: 10000, second_half: 3000, extra_time: 3000, et_second_half: 3000, shootout_start: 10000 }; // balance.js halfTimeMs / etBreakMs / etHalfTimeMs / shootoutIntroMs
    for (const t of Object.keys(life)) {
      const e = all.find((e) => e.t === t);
      if (!e) continue; // not every seed goes the distance
      const s = sceneFor(e, [20, 30], 1000)!;
      expect(s.ms, t).toBe(life[t]);
      expect(sceneFor(e, [20, 30], 15000)!.ms, t).toBe(life[t]);
      expect(s.ball[0], t).toEqual([20, 30]);
      expect(s.score, t).toEqual(e.st.sc);
    }
    expect(sceneFor(all.find((e) => e.t === "half_time")!, [20, 30], 15000)!.actors).toEqual([]);
  });

  it("period restarts are kickoff scenes (3 s banner life): ball to the centre spot, the taker on it, both sides lined up", () => {
    for (const t of ["second_half", "extra_time", "et_second_half"]) {
      const e = all.find((e) => e.t === t);
      if (!e) continue;
      const s = sceneFor(e, [20, 30], 1000)!;
      expect(s.ms, t).toBe(3000);
      expect(end(s), t).toEqual([50, 32]);
      expect(s.actors.length, t).toBeGreaterThanOrEqual(3);
      expect(Math.hypot(...(sample(s.actors[0].path, 0.5).map((v, i) => v - [50, 32][i]) as [number, number])), t).toBeLessThan(1);
    }
  });

  it("match_end is a 5 s scene carrying the winner (side) and how (by), for the full-time banner", () => {
    const e = all.find((e) => e.t === "match_end")!;
    const s = sceneFor(e, [20, 30], 1000)!;
    expect(s.ms).toBe(5000);
    expect(s.side).toBe(e.st.win);
    expect(s.by).toBe(e.st.by);
    expect(s.score).toEqual(e.st.sc);
    expect(s.ball).toEqual([[20, 30]]);
  });

  it("a build-up's named player is its collector: he ends on the engine's spot, whoever plays it to him is unlabelled — plain, own box and turnover alike — and the next pass is his (#184)", () => {
    const kinds = { plain: 0, ownBox: 0, turn: 0 };
    for (const m of matches) {
      m.forEach((e, i) => {
        if (e.t !== "build_up") return;
        expect(e.p2, `#${e.seq}`).toBeUndefined(); // the engine names only the collector
        const s = sceneFor(e, (e.from as Pt) ?? [50, 32], 15000)!;
        const named = s.actors.filter((a) => a.side === e.side && a.label === short(e.p));
        expect(named.map((a) => a.id), `#${e.seq}`).toEqual(["r"]);
        expect(named[0].path[named[0].path.length - 1], `#${e.seq}`).toEqual(e.ball); // on the ball at the engine's spot
        expect(end(s)).toEqual(e.ball);
        expect(s.actors.find((a) => a.id === "p")!.label, `#${e.seq}`).toBeUndefined();
        kinds[s.actors.some((a) => a.id === "lost") ? "turn" : s.actors.some((a) => a.id === "clear") ? "ownBox" : "plain"]++;
        // The engine's own chain: the pass that follows is the collector's, from where he collected it.
        const next = m[i + 1];
        expect(next.t, `#${e.seq}`).toBe("pass");
        expect(next.chain).toBe(e.chain);
        expect(next.p).toBe(e.p);
        expect(next.from).toEqual(e.ball);
      });
    }
    expect(kinds.plain).toBeGreaterThan(100);
    expect(kinds.ownBox).toBeGreaterThan(20);
    expect(kinds.turn).toBeGreaterThan(100);
  });

  it("every live minute carries at least two on-pitch events", () => {
    for (const m of matches) {
      const byMin = new Map<number, number>();
      for (const e of m) if (e.ball && ["first_half", "second_half"].includes(e.st.ph)) byMin.set(e.min, (byMin.get(e.min) || 0) + 1);
      for (let min = 2; min <= 44; min++) expect(byMin.get(min) || 0, `minute ${min}`).toBeGreaterThanOrEqual(2);
    }
  });
});

describe("shootout banners have what they need", () => {
  it("some seeded shootout reaches sudden death and flags a must-score kick", () => {
    const setups = events(200).flat().filter((e) => e.t === "shootout_setup");
    expect(setups.some((e) => e.kick?.sd === 1)).toBe(true);
    expect(setups.some((e) => e.kick?.must === 1)).toBe(true);
    expect(setups.some((e) => e.kick?.win === 1)).toBe(true);
  });
});
