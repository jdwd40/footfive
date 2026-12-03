/**
 * #235: break and set-piece playback runs on the fixture's published timing snapshot. Each paused scene (and a break's summary) lasts
 * exactly the engine's wait for its next event, at normal and accelerated pace; an older response without timing gets the fallback.
 */
import { createRequire } from "node:module";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { MatchEvent } from "../lib/pocketbase";
import { breakCard, breakSummary, SUMMARY_DELAY_MS } from "./breaks";
import { playhead } from "./sim";
import { sceneFor, type Pt } from "./scenes";
import { FALLBACK_TIMING, matchTiming } from "./timing";

const require = createRequire(import.meta.url);
const lib = (f: string) => require(path.resolve(__dirname, "../../pocketbase/pb_hooks/lib/" + f));
const eng = lib("matchEngine.js");
const { TEAMS } = lib("teams.js");
const { defaultStarters } = lib("tournament.js");

const team = (i: number) => {
  const t = TEAMS[i];
  return { id: t.slug, name: t.name, abbr: t.abbreviation, grade: t.grade, players: defaultStarters(t.players) };
};

/** Each paused event, the published key that is its wait, and the event the engine schedules after it. */
const WAITS: Record<string, keyof typeof FALLBACK_TIMING> = {
  half_time: "halfTimeMs",
  end_of_normal_time: "etBreakMs",
  et_half_time: "etHalfTimeMs",
  penalty_awarded: "penAwardMs",
  penalty_setup: "penSetupMs",
  shootout_start: "shootoutIntroMs",
  shootout_setup: "shootoutRevealMs",
};

/** Seeded matches at a given time scale until every paused event type has been seen (a shootout needs a draw after 120'). */
function matchesAt(scale: number) {
  const out: Array<{ events: MatchEvent[]; published: unknown }> = [];
  const seen = new Set<string>();
  for (let i = 0; i < 400 && seen.size < Object.keys(WAITS).length; i++) {
    const st = eng.createMatch({ fixtureId: "t" + i, seed: 5000 + i, kickoffAt: 0, home: team(i % 16), away: team((i * 5 + 1) % 16), timing: eng.buildTiming(6000, scale) });
    const events: MatchEvent[] = eng.advanceTo(st, 1e12);
    if (!events.some((e) => WAITS[e.t] && !seen.has(e.t))) continue;
    for (const e of events) if (WAITS[e.t]) seen.add(e.t);
    out.push({ events, published: JSON.parse(JSON.stringify(eng.publicTiming(st.timing))) });
  }
  expect([...seen].sort()).toEqual(Object.keys(WAITS).sort());
  return out;
}

describe("published match timing", () => {
  it("is the saved snapshot's durations only, and the fallback is the engine's normal-speed snapshot", () => {
    const snap = eng.buildTiming(6000, 1);
    const pub = eng.publicTiming(snap);
    expect(Object.keys(pub).sort()).toEqual(Object.keys(FALLBACK_TIMING).sort());
    for (const [k, v] of Object.entries(pub)) {
      expect(k).toMatch(/Ms$/);
      expect(typeof v).toBe("number");
    }
    expect(pub).toEqual({ ...FALLBACK_TIMING });
    expect(pub.shootoutRevealMs).toBe(6500); // the shootout setup-to-kick interval at normal speed
    // A snapshot without some keys (or none at all) publishes only what it has.
    expect(eng.publicTiming({ halfTimeMs: 600, minuteMs: 200, nope: "x" })).toEqual({ halfTimeMs: 600 });
    expect(eng.publicTiming(undefined)).toBeNull();
    expect(eng.publicTiming({ halfTimeMs: Number.NaN })).toBeNull();
  });

  it("fills a missing response, missing keys and invalid values from the fallback", () => {
    expect(matchTiming(undefined)).toEqual(FALLBACK_TIMING);
    expect(matchTiming(null)).toEqual(FALLBACK_TIMING);
    expect(matchTiming({})).toEqual(FALLBACK_TIMING);
    expect(matchTiming({ halfTimeMs: 15000, etBreakMs: -1, shootoutRevealMs: Number.POSITIVE_INFINITY })).toEqual({ ...FALLBACK_TIMING, halfTimeMs: 15000 });
  });

  it.each([1, 2, 30])("at time scale %i every break and setup scene lasts exactly the engine's wait for its next event", (scale) => {
    let checked = 0;
    for (const { events, published } of matchesAt(scale)) {
      const timing = matchTiming(published as Parameters<typeof matchTiming>[0]);
      let prev: Pt = [50, 32];
      for (const [i, e] of events.entries()) {
        const s = sceneFor(e, prev, 6000 / scale, events[i + 1], 0, undefined, timing);
        if (s) prev = s.ball[s.ball.length - 1];
        const key = WAITS[e.t];
        if (!key) continue;
        const gap = events[i + 1].at - e.at;
        expect(gap, `${e.t} wait`).toBe(timing[key]);
        expect(s!.ms, `${e.t} scene`).toBe(gap);
        if (scale === 1) expect(s!.ms).toBe(FALLBACK_TIMING[key]);
        if (e.t === "shootout_setup") expect(events[i + 1].t).toBe("shootout_kick");
        checked++;
      }
    }
    expect(checked).toBeGreaterThan(10);
  });

  it("an older response without timing plays the fallback: shootout setups last 6.5 s, up to the kick", () => {
    const { events } = matchesAt(1).find((m) => m.events.some((e) => e.t === "shootout_setup"))!;
    for (const [i, e] of events.entries()) {
      if (e.t !== "shootout_setup") continue;
      const s = sceneFor(e, [50, 32], 6000)!; // no timing argument: the fallback
      expect(s.ms).toBe(6500);
      expect(events[i + 1].at - e.at).toBe(6500);
    }
  });

  it("break summaries end at the published break end at accelerated pace, show only play the playhead has passed, and a jump lands on the right card", () => {
    const { events, published } = matchesAt(2).find((m) => m.events.some((e) => e.t === "end_of_normal_time"))!;
    const timing = matchTiming(published as Parameters<typeof matchTiming>[0]);
    expect(timing.halfTimeMs).toBe(15000);
    expect(timing.etBreakMs).toBe(10000);
    for (const t of ["half_time", "end_of_normal_time"]) {
      const i = events.findIndex((e) => e.t === t);
      const b = events[i];
      const end = events[i + 1].at;
      // The playhead (a late join or a resumed tab: any clock, no history) is on the break until the engine's next event.
      expect(playhead(events, end - 1)!.cur.seq).toBe(b.seq);
      expect(breakCard(b, b.at + SUMMARY_DELAY_MS - 1, timing)).toBeNull(); // the big banner first
      const first = breakCard(b, b.at + SUMMARY_DELAY_MS, timing)!;
      expect(first.page).toBe(0);
      expect(breakCard(b, end - 1, timing)).not.toBeNull(); // held to the end of the published break...
      expect(breakCard(b, end, timing)).toBeNull(); // ...and gone exactly when the engine ends it
      // Each card is a pure function of the clock: jumping into the middle of the break lands on the card a watcher would see.
      for (let c = b.at + SUMMARY_DELAY_MS; c < end; c += 500) {
        const card = breakCard(b, c, timing)!;
        expect(card.page).toBe(Math.min(3, Math.floor((c - b.at - SUMMARY_DELAY_MS) / card.cardMs)));
      }
      // The summary holds only events up to the break: nothing the playhead has not yet passed.
      const s = breakSummary(events, b.seq)!;
      expect(s.goals.every((g) => g.seq < b.seq)).toBe(true);
      expect(s.shots.every((x) => x.seq < b.seq)).toBe(true);
      expect(breakSummary(events.filter((e) => e.at <= b.at), b.seq)).toEqual(s);
    }
  });
});
