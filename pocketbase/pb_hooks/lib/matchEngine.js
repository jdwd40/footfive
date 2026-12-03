/**
 * FootFive match engine v2 — server-authoritative, incremental, deterministic.
 *
 * - The world tick calls advanceTo(state, now). Only steps whose start time has
 *   arrived are simulated; nothing beyond the current step is pre-generated.
 * - One ordered event stream per match. Every event carries the resulting public
 *   state (`st`): score, shootout, phase, clock anchor, stats, danger flag.
 *   Scoreboards, tickers, commentary, statistics and highlights all read it.
 * - A step narrates a match minute over its real duration, so some events have
 *   `at` slightly in the future. The API only publishes events with at <= now,
 *   and no event reveals the outcome of a later one (a shot never carries its
 *   result; a penalty award never carries the kick).
 * - Shootout goals live in `so` only and never touch `score`.
 */
var balMod, effMod;
try {
  balMod = require(__hooks + "/lib/balance.js");
  effMod = require(__hooks + "/lib/effectiveStats.js");
} catch (e) {
  balMod = require("./balance.js");
  effMod = require("./effectiveStats.js");
}
var BALANCE = balMod.BALANCE;
var M = BALANCE.match;
var coachingMod = balMod.coachingMod;
var effectiveTeamStrength = effMod.effectiveTeamStrength;

var PERIOD_END = { first_half: 45, second_half: 90, extra_time_1: 105, extra_time_2: 120 };
var OTHER = { home: "away", away: "home" };
var LIVE_PHASES = ["first_half", "second_half", "extra_time_1", "extra_time_2"];

function clamp(n, lo, hi) {
  return Math.max(lo, Math.min(hi, n));
}

function mulberry32(seed) {
  var a = seed >>> 0;
  return function () {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    var t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function hashSeed(str) {
  var h = 2166136261;
  var s = String(str);
  for (var i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/** Resumable RNG: the counter is part of the persisted state. */
function rnd(st) {
  st.rc = (st.rc || 0) + 1;
  return mulberry32((st.seed + Math.imul(st.rc, 9973)) >>> 0)();
}

function pick(st, list) {
  return list[Math.floor(rnd(st) * list.length) % list.length];
}

function emptyStats() {
  return { sh: 0, sot: 0, sv: 0, co: 0, fo: 0, yc: 0, rc: 0, pen: 0 };
}

/** Wall-clock timings (ms). `scale` > 1 speeds everything up (tests only). */
function buildTiming(minuteMs, scale) {
  var k = scale && scale > 0 ? scale : 1;
  var t = { minuteMs: Math.max(50, Math.round(minuteMs / k)) };
  var keys = [
    "halfTimeMs",
    "etBreakMs",
    "etHalfTimeMs",
    "goalPauseMs",
    "penAwardMs",
    "penSetupMs",
    "penRestartMs",
    "shootoutIntroMs",
    "shootoutKickMs",
    "shootoutRevealMs",
    "endMs",
    "resultHoldMs",
    "kickoffHoldMs",
  ];
  for (var i = 0; i < keys.length; i++) t[keys[i]] = Math.max(20, Math.round(M[keys[i]] / k));
  return t;
}

/**
 * #235: the saved timing snapshot's pauses the live pitch plays through (breaks, the penalty award and setup, the shootout intro and
 * each shootout kick's setup-to-kick wait), for the match response. Durations (ms) only, and only finite positive ones: a key the
 * snapshot lacks is left out, so the client keeps its fallback for it.
 */
var PUBLIC_TIMING_KEYS = ["halfTimeMs", "etBreakMs", "etHalfTimeMs", "penAwardMs", "penSetupMs", "shootoutIntroMs", "shootoutRevealMs"];
function publicTiming(T) {
  if (!T || typeof T !== "object") return null;
  var out = {};
  var n = 0;
  for (var i = 0; i < PUBLIC_TIMING_KEYS.length; i++) {
    var k = PUBLIC_TIMING_KEYS[i];
    var v = T[k];
    if (typeof v === "number" && isFinite(v) && v > 0) {
      out[k] = Math.round(v);
      n++;
    }
  }
  return n ? out : null;
}

function teamState(t) {
  var src = t.players || [];
  var players = [];
  var no = 2;
  for (var i = 0; i < src.length; i++) {
    var p = src[i];
    var starter = !!p.is_starter;
    players.push({
      id: p.id || "",
      name: p.name || "Player " + (i + 1),
      role: p.role || "util",
      attack: p.attack || 50,
      defence: p.defence || 50,
      energy: p.energy != null ? p.energy : 100,
      condition: p.condition != null ? p.condition : 100,
      e0: p.energy != null ? p.energy : 100,
      c0: p.condition != null ? p.condition : 100,
      intensity: p.intensity || "balanced",
      is_starter: starter,
      sentOff: false,
      no: p.role === "gk" && starter ? 1 : no++,
    });
  }
  return {
    id: t.id || "",
    name: t.name || "Team",
    abbr: t.abbr || String(t.name || "TEA").slice(0, 3).toUpperCase(),
    grade: t.grade || "C",
    stance: t.stance || "balanced",
    ai: !!t.ai,
    oc: !!t.oc,
    players: players,
  };
}

/**
 * @param o { fixtureId, seed, kickoffAt, timing, home, away }
 *   home/away: { id, name, abbr, grade, players[], stance, ai, oc }
 */
function createMatch(o) {
  return {
    v: 2,
    fx: o.fixtureId || "",
    seed: o.seed >>> 0 || 1,
    rc: 0,
    seq: 0,
    timing: o.timing || buildTiming(15000, 1),
    teams: { home: teamState(o.home), away: teamState(o.away) },
    phase: "pre",
    minute: 0,
    nextAt: o.kickoffAt,
    score: [0, 0],
    so: null,
    stats: { home: emptyStats(), away: emptyStats() },
    possMin: [0, 0],
    ball: [50, 32],
    bs: null, // side in possession of `ball` after the last event (null: nobody / a restart)
    counter: null,
    pending: {},
    danger: false,
    winner: null,
    by: null,
    finishedAt: null,
  };
}

// ---------------------------------------------------------------- strength

function active(st, side) {
  return st.teams[side].players.filter(function (p) {
    return p.is_starter && !p.sentOff;
  });
}

function strength(st, side) {
  var t = st.teams[side];
  var list = active(st, side);
  var eff = effectiveTeamStrength(list, {
    grade: t.grade,
    overclock: t.oc,
  });
  var numbers = Math.pow(Math.max(list.length, 1) / 5, 0.8);
  return { atk: eff.attack * numbers, def: eff.defence * numbers };
}

/**
 * Match tempo from both stances: Attack opens up chances at both ends, Defend closes them
 * down at both ends, and opposite stances cancel. It moves both sides' edge equally, so a
 * stance trades risk for reward instead of adding strength.
 */
function tempo(st) {
  return coachingMod(st.teams.home.stance).tempo + coachingMod(st.teams.away.stance).tempo;
}

/** Attacking edge of `side` (about 0 for evenly matched teams at a balanced tempo). */
function edge(st, side) {
  return strength(st, side).atk - strength(st, OTHER[side]).def + M.edgeOffset + tempo(st);
}

function keeper(st, side) {
  var list = active(st, side);
  for (var i = 0; i < list.length; i++) if (list[i].role === "gk") return list[i];
  return list[list.length - 1] || st.teams[side].players[0];
}

function weightedPick(st, list, weightFn) {
  var total = 0;
  for (var i = 0; i < list.length; i++) total += weightFn(list[i]);
  var r = rnd(st) * total;
  for (var j = 0; j < list.length; j++) {
    r -= weightFn(list[j]);
    if (r <= 0) return list[j];
  }
  return list[list.length - 1];
}

function outfield(st, side, exclude) {
  var list = active(st, side).filter(function (p) {
    return p.role !== "gk" && (!exclude || p.name !== exclude.name);
  });
  return list.length ? list : active(st, side);
}

function attacker(st, side, exclude) {
  return weightedPick(st, outfield(st, side, exclude), function (p) {
    return (p.attack || 50) + 10;
  });
}

function defender(st, side) {
  return weightedPick(st, outfield(st, side), function (p) {
    return (p.defence || 50) + 10;
  });
}

/** #219: is `side` trailing late (from urgencyMinute, extra time included) at the start of the current minute? */
function urgent(st, side) {
  var mine = st.score[side === "home" ? 0 : 1];
  var theirs = st.score[side === "home" ? 1 : 0];
  return st.minute >= M.urgencyMinute && mine < theirs;
}

/** Per-minute probabilities for an attacking side. `urg` (#219): it is trailing late, so it attacks in more minutes. */
function chanceModel(st, side, urg) {
  var e = edge(st, side);
  return {
    e: e,
    pSeq: clamp(M.seqBase * Math.exp(M.seqK * e), 0.08, 0.6) * (urg ? M.urgencySeq : 1),
    pShot: clamp(M.shotBase * Math.exp(M.shotK * e), 0.2, 0.85),
    pOn: clamp(M.onTargetBase * Math.exp(M.onTargetK * e), 0.25, 0.75),
    pPen: clamp(M.penBase + M.penK * Math.max(0, e), 0, 0.05),
  };
}

/** #219: a counter-attack's chances: the same move, with fewer defenders back. */
function counterModel(c) {
  return { e: c.e, pSeq: c.pSeq, pShot: clamp(c.pShot * M.counterShot, 0.2, 0.9), pOn: c.pOn, pPen: c.pPen };
}

/** #219: chance that `side`, which won the ball last minute and has it again, breaks at once. Higher when the loser trails late. */
function counterChance(urgLoser) {
  return clamp(M.counterRate * (urgLoser ? M.counterRisk : 1), 0, 1);
}

function saveChance(st, shooter, defSide) {
  var gk = keeper(st, defSide);
  return clamp(M.saveBase + ((gk.defence || 60) - (shooter.attack || 60)) * M.saveK, 0.3, 0.8);
}

/** `urg` (#219): { home, away } trailing late; such a side has a little more of the ball. */
function homePossession(st, counter, urg) {
  var h = strength(st, "home");
  var a = strength(st, "away");
  var p = 0.5 + ((h.atk + h.def) / 2 - (a.atk + a.def) / 2) * M.possK;
  if (counter === "home") p += 0.15;
  if (counter === "away") p -= 0.15;
  if (urg && urg.home) p += M.urgencyPoss;
  if (urg && urg.away) p -= M.urgencyPoss;
  return clamp(p, 0.25, 0.75);
}

/**
 * #219: the save chances `defSide`'s keeper has against the other side's shooters, weighted as attacker() picks them (attack
 * + 10): [{ w, s }]. The odds model averages over them; a single save chance at the mean shooter would ignore saveChance's
 * clamps, which bind for a weak keeper against strong shooters and a strong keeper against weak ones (#219 review F1).
 */
function saveMix(st, defSide) {
  var list = outfield(st, OTHER[defSide]);
  var tot = 0;
  var out = [];
  for (var i = 0; i < list.length; i++) tot += (list[i].attack || 50) + 10;
  for (var j = 0; j < list.length; j++) out.push({ w: ((list[j].attack || 50) + 10) / tot, s: saveChance(st, list[j], defSide) });
  return out;
}

/**
 * The mean of saveMix's save chances. An attack's chances (attackFlat) are linear in the save chance over saveChance's whole range
 * (0.3–0.8: their own clamps never bind there), so at this mean they equal the average over the shooters.
 */
function meanSave(st, defSide) {
  var mix = saveMix(st, defSide);
  var s = 0;
  for (var i = 0; i < mix.length; i++) s += mix[i].w * mix[i].s;
  return s;
}

/** homePossession from `me`'s side, from the strengths `S` ({ home, away }), so goalRates is mirror-exact. */
function possessionFrom(S, me, counter, urg) {
  var a = S[me];
  var b = S[OTHER[me]];
  var p = 0.5 + ((a.atk + a.def) / 2 - (b.atk + b.def) / 2) * M.possK;
  if (counter === me) p += 0.15;
  if (counter === OTHER[me]) p -= 0.15;
  if (urg && urg[me]) p += M.urgencyPoss;
  if (urg && urg[OTHER[me]]) p -= M.urgencyPoss;
  return clamp(p, 0.25, 0.75);
}

/**
 * #219: both sides' strengths after `k` more minutes of wear (energy and condition drain, as wear() applies them each
 * minute), without touching the match state. k = 0: the strengths now.
 */
function wornStrengths(st, k) {
  var out = {};
  ["home", "away"].forEach(function (side) {
    var t = st.teams[side];
    var list = active(st, side).map(function (p) {
      var q = {};
      for (var key in p) q[key] = p[key];
      if (k > 0) {
        var im = BALANCE.intensity[p.intensity] || BALANCE.intensity.balanced;
        q.energy = clamp(p.energy - k * BALANCE.energyDrainPerMinute * (im.energyUse || 1), 0, 100);
        q.condition = clamp(p.condition - k * BALANCE.conditionWearPerMinute * (im.condition || 1), 0, 100);
      }
      return q;
    });
    var eff = effectiveTeamStrength(list, { grade: t.grade, overclock: t.oc });
    var numbers = Math.pow(Math.max(list.length, 1) / 5, 0.8);
    out[side] = { atk: eff.attack * numbers, def: eff.defence * numbers };
  });
  return out;
}

/**
 * Expected goals per match minute for each side — the odds model uses this. `sit` (#219, optional): { stance: { home, away },
 * urg: { home, away }, minute } plays the match in that game state (the stances the teams would take, who is trailing late)
 * after `minute` more minutes of wear; without it, the teams' current stances, no urgency and no further wear. Counters are a
 * Markov chain over the flag a minute starts with (st.counter: none / home / away), solved exactly for its stationary mix
 * (sideRate), so possession swings, counter-attacks and the counter risk of a committed side are all priced in. A minute holds
 * at most one attack, so these are also per-minute goal probabilities.
 */
function goalRates(st, sit) {
  var S = wornStrengths(st, (sit && sit.minute) || 0);
  var save = { home: meanSave(st, "home"), away: meanSave(st, "away") };
  var stance = (sit && sit.stance) || { home: st.teams.home.stance, away: st.teams.away.stance };
  return ratesFrom(S, save, stance, (sit && sit.urg) || { home: false, away: false });
}

/**
 * One attack's chances, as attack() plays it (flat: the odds model runs this in PocketBase's VM, where objects and calls
 * are costly): P(goal) into out[o], P(the defenders win it and can counter) into out[o + 1].
 */
function attackFlat(pShot, pOn, pPen, save, ctr, out, o) {
  var sv = clamp(save + (ctr ? 0 : M.longShotRate * M.longShotSaveBonus), 0, 0.95);
  var rbOn = (1 - M.blockRate) * pOn * M.reboundOn;
  var rbSv = clamp(save - M.reboundSaveDrop, 0.2, 0.8);
  var on = (1 - M.blockRate) * pOn;
  var rebShots = on * sv * M.reboundSave + M.blockRate * M.reboundBlock;
  var shotGoal = on * (1 - sv) + rebShots * (rbOn * (1 - rbSv));
  var shotCounter = on * sv * (1 - M.reboundSave) * 0.3 + rebShots * (rbOn * rbSv * 0.3);
  out[o] = pPen * M.penScore + (1 - pPen) * pShot * shotGoal;
  out[o + 1] = pPen * (1 - M.penScore) + (1 - pPen) * (1 - pShot + pShot * shotCounter);
}

/**
 * Per-minute figures for `side` in possession: [plain goal, plain counter-to-them, goal and counter when it won the ball
 * last minute]. A plain minute is an attack (pSeq) or midfield (a tackle 40% of the time); a minute after winning the ball
 * breaks with counterChance, else plays as a plain one.
 */
function sideFigures(S, side, tp, urg, save) {
  var e = S[side].atk - S[OTHER[side]].def + M.edgeOffset + tp;
  var pSeq = clamp(M.seqBase * Math.exp(M.seqK * e), 0.08, 0.6) * (urg[side] ? M.urgencySeq : 1);
  var pShot = clamp(M.shotBase * Math.exp(M.shotK * e), 0.2, 0.85);
  var pOn = clamp(M.onTargetBase * Math.exp(M.onTargetK * e), 0.25, 0.75);
  var pPen = clamp(M.penBase + M.penK * Math.max(0, e), 0, 0.05);
  var f = [0, 0, 0, 0];
  attackFlat(pShot, pOn, pPen, save, false, f, 0);
  attackFlat(clamp(pShot * M.counterShot, 0.2, 0.9), pOn, pPen, save, true, f, 2);
  var plainGoal = pSeq * f[0];
  var plainCounter = pSeq * f[1] + (1 - pSeq) * 0.4;
  var kc = counterChance(urg[OTHER[side]]);
  return [plainGoal, plainCounter, kc * f[2] + (1 - kc) * plainGoal, kc * f[3] + (1 - kc) * plainCounter];
}

/** goalRates from cached strengths `S` and each keeper's mean save chance (`save[side]`: meanSave against the other side's shooters). */
function ratesFrom(S, save, stance, urg) {
  var tp = coachingMod(stance.home).tempo + coachingMod(stance.away).tempo;
  var fh = sideFigures(S, "home", tp, urg, save.away);
  var fa = sideFigures(S, "away", tp, urg, save.home);
  return { home: sideRate(S, "home", fh, fa, urg), away: sideRate(S, "away", fa, fh, urg) };
}

/**
 * goalRates' counter chain from `me`'s side (so identical teams get bit-identical rates): the flag a minute starts with is
 * none (0), mine (1: I won the ball last minute) or theirs (2). Its stationary mix is solved in closed form (the Markov chain
 * tree theorem for three states) and my goals summed over it. `fm` / `ft`: sideFigures for me and them.
 */
function sideRate(S, me, fm, ft, urg) {
  var them = OTHER[me];
  var m0 = possessionFrom(S, me, null, urg);
  var m1 = possessionFrom(S, me, me, urg);
  var m2 = possessionFrom(S, me, them, urg);
  // From each flag: I lose it (to them), or they lose it (to me).
  var toThem0 = m0 * fm[1], toMe0 = (1 - m0) * ft[1];
  var toThem1 = m1 * fm[3], toMe1 = (1 - m1) * ft[1];
  var toThem2 = m2 * fm[1], toMe2 = (1 - m2) * ft[3];
  var T01 = toMe0, T02 = toThem0;
  var T10 = 1 - toMe1 - toThem1, T12 = toThem1;
  var T20 = 1 - toMe2 - toThem2, T21 = toMe2;
  var w0 = T10 * T20 + T12 * T20 + T21 * T10;
  var w1 = T01 * T21 + T02 * T21 + T20 * T01;
  var w2 = T02 * T12 + T01 * T12 + T10 * T02;
  var tot = w0 + w1 + w2;
  return (w0 / tot) * m0 * fm[0] + (w1 / tot) * m1 * fm[2] + (w2 / tot) * m2 * fm[0];
}

// ---------------------------------------------------------------- emission

function statArr(s) {
  return [s.sh, s.sot, s.sv, s.co, s.fo, s.yc, s.rc, s.pen];
}

function snapshot(st, clk) {
  var tot = st.possMin[0] + st.possMin[1];
  var pos = tot ? Math.round((st.possMin[0] / tot) * 100) : 50;
  var so = null;
  if (st.so) {
    so = {
      h: st.so.h,
      a: st.so.a,
      th: st.so.th,
      ta: st.so.ta,
      first: st.so.first,
      next: st.so.done ? null : st.so.next,
      sd: st.so.th >= 5 && st.so.ta >= 5 && !st.so.done,
      k: st.so.kicks.map(function (k) {
        return [k.side === "home" ? 0 : 1, k.outcome, k.taker];
      }),
    };
  }
  return {
    sc: [st.score[0], st.score[1]],
    so: so,
    ph: st.phase,
    clk: clk,
    pos: pos,
    x: [statArr(st.stats.home), statArr(st.stats.away)],
    d: st.danger ? 1 : 0,
    cs: [st.teams.home.stance, st.teams.away.stance], // #228: only stances already applied at this published row
    win: st.winner,
    by: st.by,
  };
}

function emit(st, out, t, type, ev) {
  st.seq += 1;
  var e = ev || {};
  e.seq = st.seq;
  // Publication order must equal sequence order.
  e.at = Math.max(Math.round(t), st.lastAt || 0);
  st.lastAt = e.at;
  e.t = type;
  if (e.min == null) e.min = st.minute;
  e.st = snapshot(st, e.clk === undefined ? null : e.clk);
  delete e.clk;
  out.push(e);
  return e;
}

function abbr(st, side) {
  return st.teams[side].abbr;
}

function tname(st, side) {
  return st.teams[side].name;
}

function scoreline(st) {
  return abbr(st, "home") + " " + st.score[0] + "–" + st.score[1] + " " + abbr(st, "away");
}

function vs(st) {
  return abbr(st, "home") + " v " + abbr(st, "away");
}

/** Pitch is 100 x 64. Home attacks towards x = 100, away towards x = 0. */
function px(side, x) {
  return side === "home" ? x : 100 - x;
}

function pos(side, x, y) {
  return [Math.round(px(side, x)), Math.round(y)];
}

// ---------------------------------------------------------------- minute

function applyStance(st, out, t, s, side, stance, by) {
  var team = st.teams[side];
  if (team.stance === stance) return;
  team.stance = stance;
  emit(st, out, t, "coaching", {
    side: side,
    stance: stance,
    by: by,
    min: Math.floor(s / 60) + 1, // the minute it takes effect
    text:
      stance === "attack"
        ? tname(st, side) + " push forward — Attack"
        : stance === "defend"
          ? tname(st, side) + " drop deeper — Defend"
          : tname(st, side) + " settle back to Balanced",
    clk: { s: s, run: 1 },
  });
}

/** AI stance thresholds (minutes). The in-play odds model (inPlayModel, odds.js) follows the same policy. */
var AI = { chase: 70, protect: 78, settle: 100 };

function aiStanceFor(m, mine, theirs) {
  if (m >= AI.chase && mine < theirs) return "attack";
  if (m >= AI.settle && mine === theirs) return "attack";
  if (m >= AI.protect && mine === theirs + 1) return "defend";
  return "balanced";
}

function aiStance(st, side) {
  var mine = st.score[side === "home" ? 0 : 1];
  var theirs = st.score[side === "home" ? 1 : 0];
  return aiStanceFor(st.minute + 1, mine, theirs); // called before the minute starts
}

/** #219: minutes at which inPlayModel samples the rates (wear grows with the minute); odds.js interpolates between them. */
var MODEL_MINUTES = [0, 60, 120]; // linear interpolation between them is within 0.2% of the per-minute rates

/**
 * Kickoff odds model. The six score/urgency states retain #219's AI policy and wear sampling.
 * #228: manager-run sides also get every possible current stance index (`v`) into deduplicated tables (`vr`); public
 * snapshots select the table in odds.js.
 * No future manager command enters the model. `cs` is the kickoff fallback and `ai` distinguishes automatic stance policy.
 */
function inPlayModel(st) {
  var H = st.teams.home;
  var A = st.teams.away;
  var r6 = function (x) { return Math.round(x * 1e6) / 1e6; };
  var save = { home: meanSave(st, "home"), away: meanSave(st, "away") };
  var states = {
    n: ["kick", "kick", false, false],
    hT: ["attack", "balanced", true, false],
    hT1: ["attack", "defend", true, false],
    aT: ["balanced", "attack", false, true],
    aT1: ["defend", "attack", false, true],
    L: ["attack", "attack", false, false],
  };
  var strengths = [];
  for (var i = 0; i < MODEL_MINUTES.length; i++) strengths.push(wornStrengths(st, MODEL_MINUTES[i]));
  function table(home, away) {
    var r = {};
    for (var key in states) r[key] = [];
    for (var j = 0; j < MODEL_MINUTES.length; j++) {
      for (var key2 in states) {
        var d = states[key2];
        var stance = d[0] === "kick" ? { home: home, away: away } : { home: H.ai ? d[0] : home, away: A.ai ? d[1] : away };
        var g = ratesFrom(strengths[j], save, stance, { home: d[2], away: d[3] });
        r[key2].push(r6(g.home), r6(g.away));
      }
    }
    return r;
  }
  var r = table(H.stance, A.stance);
  var model = {
    lh: r.n[0], la: r.n[1],
    at: { chase: AI.chase, protect: AI.protect, settle: AI.settle },
    k: MODEL_MINUTES.slice(), r: r,
  };
  if (!H.ai || !A.ai) {
    model.cs = [H.stance, A.stance];
    model.ai = [H.ai, A.ai];
    model.v = {};
    model.vr = [];
    var unique = {};
    var hs = H.ai ? [H.stance] : ["balanced", "attack", "defend"];
    var as = A.ai ? [A.stance] : ["balanced", "attack", "defend"];
    for (var h = 0; h < hs.length; h++) for (var a = 0; a < as.length; a++) {
      var key3 = hs[h] + ":" + as[a];
      var vr = hs[h] === H.stance && as[a] === A.stance ? r : table(hs[h], as[a]);
      // Only tempo sums affect these rates; equal tables share one JSON payload (nine manual combinations need five).
      var encoded = JSON.stringify(vr);
      if (!Object.prototype.hasOwnProperty.call(unique, encoded)) {
        unique[encoded] = model.vr.length;
        model.vr.push(vr);
      }
      model.v[key3] = unique[encoded];
    }
  }
  return model;
}

function wear(st) {
  ["home", "away"].forEach(function (side) {
    var list = active(st, side);
    for (var i = 0; i < list.length; i++) {
      var p = list[i];
      var im = BALANCE.intensity[p.intensity] || BALANCE.intensity.balanced;
      p.energy = clamp(p.energy - BALANCE.energyDrainPerMinute * (im.energyUse || 1), 0, 100);
      p.condition = clamp(p.condition - BALANCE.conditionWearPerMinute * (im.condition || 1), 0, 100);
    }
  });
}

/** Minute context: absolute time and clock for a fraction of the minute. */
function Ctx(st) {
  this.t0 = st.nextAt;
  this.m = st.minute + 1;
  this.s0 = (this.m - 1) * 60;
  this.dur = st.timing.minuteMs;
  this.pause = 0;
}
Ctx.prototype.at = function (f) {
  return this.t0 + Math.round(f * this.dur) + this.pause;
};
Ctx.prototype.s = function (f) {
  return this.s0 + Math.min(59, Math.floor(f * 60));
};
Ctx.prototype.clk = function (f) {
  return { s: this.s(f), run: 1 };
};

function playMinute(st, out) {
  var ctx = new Ctx(st);
  var first = out.length;
  ["home", "away"].forEach(function (side) {
    var team = st.teams[side];
    if (team.ai) applyStance(st, out, ctx.t0, ctx.s0, side, aiStance(st, side), "ai");
    else if (st.pending[side]) applyStance(st, out, ctx.t0, ctx.s0, side, st.pending[side], "manager");
    delete st.pending[side];
  });
  st.minute = ctx.m;

  wear(st);
  var urg = { home: urgent(st, "home"), away: urgent(st, "away") };
  var won = st.counter; // the side that won the ball last minute (#219: read before it is cleared)
  var side = rnd(st) < homePossession(st, won, urg) ? "home" : "away";
  st.counter = null;
  st.possMin[side === "home" ? 0 : 1] += 1;

  var foulMul = (coachingMod(st.teams.home.stance).foul + coachingMod(st.teams.away.stance).foul) / 2;
  if (rnd(st) < M.foulRate * foulMul) foulEvent(st, out, ctx, OTHER[side]);

  var c = chanceModel(st, side, urg[side]);
  // #219: a side that won the ball and keeps it breaks at once, more often when the side that lost it is trailing late.
  if (won === side && rnd(st) < counterChance(urg[OTHER[side]])) attack(st, out, ctx, side, counterModel(c), true);
  else if (rnd(st) < c.pSeq) attack(st, out, ctx, side, c);
  else midfield(st, out, ctx, side);

  // #219: when a minute's last row lands within 0.1 of a minute of its end (or past it), the next minute waits until 0.1 of a
  // minute after that row, so nothing that follows is published on top of its scene. This applies to any minute that runs
  // late, not only rebounds: a move whose result hold or bounce ends near the minute's end triggers it too. It fires in ~98% of
  // matches with every #219 feature off, moving the final whistle by 1.2 s on average (max 4.3 s; #219 review). Timing only.
  var minAt = st.lastAt + Math.round(0.1 * ctx.dur);
  if (out.length > first && minAt > ctx.t0 + ctx.dur + ctx.pause) ctx.pause = minAt - ctx.t0 - ctx.dur;

  cosmetic(st, out, ctx, first);
  halfChance(st, out, ctx, first);
  st.nextAt = ctx.t0 + ctx.dur + ctx.pause;
  if (PERIOD_END[st.phase] === ctx.m) periodEnd(st, out);
}

/** Off-ball minute: 2–3 passes, maybe lost to a tackle. Keeps the pitch alive between attacks. */
function midfield(st, out, ctx, side) {
  var f = 0.1 + rnd(st) * 0.1;
  var last = attacker(st, side);
  var n = 2 + (rnd(st) < 0.5 ? 1 : 0);
  var turn = takeBall(st, side);
  for (var i = 0; i < n; i++) {
    var recv = attacker(st, side, last);
    var from = st.ball;
    // #213: on from where the ball is (up to 3 back, 13 on, between x22 and x66 in the attacking direction), not a random spot in
    // the own half. The same two draws in the same order, so the RNG stream and every outcome are unchanged; only positions move.
    st.ball = pos(side, clamp(px(side, from[0]) + rnd(st) * 16 - 3, 22, 66), 8 + rnd(st) * 48);
    emit(st, out, ctx.at(f), "pass", {
      side: side,
      p: last.name,
      p2: recv.name,
      from: from,
      ball: st.ball,
      turn: i === 0 && turn ? 1 : undefined,
      text: pick(st, [last.name + " to " + recv.name, last.name + " knocks it to " + recv.name, recv.name + " collects from " + last.name]),
      clk: ctx.clk(f),
    });
    last = recv;
    f += 0.22;
  }
  if (rnd(st) < 0.4) {
    var d = defender(st, OTHER[side]);
    var from2 = st.ball;
    st.ball = pos(OTHER[side], 30 + rnd(st) * 20, clamp(st.ball[1] + (rnd(st) - 0.5) * 16, 6, 58));
    emit(st, out, ctx.at(f), "tackle", { side: OTHER[side], p: d.name, p2: last.name, from: from2, ball: st.ball, text: d.name + " wins it back for " + abbr(st, OTHER[side]), clk: ctx.clk(f) });
    st.counter = OTHER[side];
    st.bs = OTHER[side];
  }
}

/** `side` starts a move: 1 when the other team had the ball (the first touch is a turnover the client can show), else 0. */
function takeBall(st, side) {
  var turn = st.bs && st.bs !== side ? 1 : 0;
  st.bs = side;
  return turn;
}

function foulEvent(st, out, ctx, side) {
  var offender = defender(st, side);
  var victim = attacker(st, OTHER[side]);
  st.stats[side].fo += 1;
  var f = 0.04;
  emit(st, out, ctx.at(f), "foul", {
    side: side,
    p: offender.name,
    p2: victim.name,
    ball: st.ball,
    text: "Foul by " + offender.name + " on " + victim.name,
    clk: ctx.clk(f),
  });
  var r = rnd(st);
  var card = null;
  if (r < M.straightRed) card = "red";
  else if (r < M.straightRed + M.yellowRate) {
    offender.yellows = (offender.yellows || 0) + 1;
    card = offender.yellows >= 2 ? "second_yellow" : "yellow";
  }
  if (!card) return;
  if (card === "yellow") {
    st.stats[side].yc += 1;
    emit(st, out, ctx.at(f + 0.05), "yellow_card", {
      side: side,
      p: offender.name,
      text: "Yellow card — " + offender.name + " (" + abbr(st, side) + ")",
      clk: ctx.clk(f + 0.05),
    });
    ctx.pause += st.timing.resultHoldMs; // the card is shown before play moves on
    return;
  }
  offender.sentOff = true;
  st.stats[side].rc += 1;
  emit(st, out, ctx.at(f + 0.05), "red_card", {
    side: side,
    p: offender.name,
    major: 1,
    text: (card === "red" ? "Red card! " : "Second yellow! ") + offender.name + " (" + abbr(st, side) + ") is sent off",
    tick: vs(st) + " — Red card: " + offender.name + " (" + abbr(st, side) + "), " + ctx.m + "′.",
    clk: ctx.clk(f + 0.05),
  });
  ctx.pause += st.timing.resultHoldMs;
}

/**
 * One coherent attacking sequence:
 * build-up → passes → progression (through ball / dribble / cross) → outcome.
 * The outcome is decided first so every narrated step agrees with it.
 * `ctr` (#219): a counter-attack. The side won the ball last minute and breaks from where it won it: the build-up carries
 * `ctr: 1`, one or two long forward passes, then always a progression into the final third (no shot from range; a failed
 * counter dies there, as #218's deep turnovers do). c is counterModel's, with its better shot chance.
 */
function attack(st, out, ctx, side, c, ctr) {
  var def = OTHER[side];
  var outcome;
  if (rnd(st) < c.pPen) outcome = "penalty";
  else if (rnd(st) < c.pShot) {
    if (rnd(st) < M.blockRate) outcome = "block";
    else if (rnd(st) < c.pOn) outcome = "on_target";
    else outcome = rnd(st) < M.woodworkRate ? "woodwork" : "miss";
  } else outcome = rnd(st) < 0.55 ? "tackle" : "interception";

  // An occasional shot comes from range, without final-third progression.
  var isShot = outcome === "block" || outcome === "on_target" || outcome === "woodwork" || outcome === "miss";
  var long = isShot && !ctr && rnd(st) < M.longShotRate; // #219: a counter always runs into the final third

  var chain = st.seq + 1;
  var f = 0.12 + rnd(st) * 0.08;
  var STEP = 0.11;
  var passer = attacker(st, side);
  var x, y;
  if (ctr) {
    // From where the ball was won, a touch on; a keeper who has it throws it straight out.
    var won = px(side, st.ball[0]);
    x = won < 15 ? 22 + rnd(st) * 10 : clamp(won + 3 + rnd(st) * 5, 12, 60);
    y = clamp(st.ball[1] + (rnd(st) - 0.5) * 8, 8, 56);
  } else {
    x = 20 + rnd(st) * 18;
    y = 12 + rnd(st) * 40;
  }
  var ball = pos(side, x, y);
  var turn = takeBall(st, side);
  // The build-up itself reveals that a real attack has started. Suspend before publishing it, including counters.
  st.danger = true;
  emit(st, out, ctx.at(f), "build_up", {
    side: side,
    chain: chain,
    p: passer.name,
    from: st.ball,
    ball: ball,
    turn: turn || undefined,
    ctr: ctr ? 1 : undefined,
    text: ctr
      ? pick(st, [tname(st, side) + " break quickly through " + passer.name, "Counter-attack! " + passer.name + " carries it forward", passer.name + " springs the break for " + abbr(st, side)])
      : turn
          ? pick(st, [tname(st, side) + " win it back through " + passer.name, passer.name + " collects for " + abbr(st, side), tname(st, side) + " come away with it"])
          : pick(st, [tname(st, side) + " build from the back", passer.name + " collects for " + abbr(st, side), tname(st, side) + " work it forward"]),
    clk: ctx.clk(f),
  });

  var last = passer;
  var passes = ctr ? 1 + (rnd(st) < 0.5 ? 1 : 0) : 2 + Math.floor(rnd(st) * 3);
  for (var i = 0; i < passes; i++) {
    f += STEP;
    var back = !ctr && i > 0 && rnd(st) < 0.4 && passer.name !== last.name;
    var recv = back ? passer : attacker(st, side, last);
    x = ctr ? Math.min(x + 12 + rnd(st) * 7, 70) : Math.min(x + 8 + rnd(st) * 9, 68);
    y = clamp(y + (rnd(st) - 0.5) * 28, 6, 58);
    var from = ball;
    ball = pos(side, x, y);
    emit(st, out, ctx.at(f), "pass", {
      side: side,
      chain: chain,
      p: last.name,
      p2: recv.name,
      from: from,
      ball: ball,
      text: back
        ? recv.name + " gets the return pass from " + last.name
        : pick(st, [last.name + " finds " + recv.name, last.name + " slides it to " + recv.name, last.name + " plays it into " + recv.name]),
      clk: ctx.clk(f),
    });
    last = recv;
  }

  // #218: about half of the failed attacks get into the final third first — a progression shaped like the shot path's — and die
  // there: a last-ditch tackle or a clearance after a dribble or through ball, a keeper claim or a clearance after a cross or
  // through ball. Markets remain suspended from the build-up (#229) and reopen with the turnover, as for a shot result.
  if ((outcome === "tackle" || outcome === "interception") && (ctr || rnd(st) < M.deepTurnoverRate)) return deepTurnover(st, out, ctx, side, outcome, chain, f, last, x, y, ball);

  if (outcome === "tackle" || outcome === "interception") {
    f += STEP;
    var d = defender(st, def);
    var from2 = ball;
    ball = pos(side, Math.min(x + 6 + rnd(st) * 10, 74), clamp(y + (rnd(st) - 0.5) * 16, 6, 58));
    st.danger = false; // a shallow turnover ends the attack just as a final-third stop does
    emit(st, out, ctx.at(f), outcome, {
      side: def,
      chain: chain,
      p: d.name,
      p2: last.name,
      from: from2,
      ball: ball,
      text:
        outcome === "tackle"
          ? pick(st, [d.name + " slides in and wins it for " + abbr(st, def), d.name + " stands up " + last.name + " and takes the ball"])
          : pick(st, [d.name + " reads it and intercepts", d.name + " steps in to cut out the pass"]),
      clk: ctx.clk(f),
    });
    st.ball = ball;
    st.counter = def;
    st.bs = def;
    return;
  }

  // Progression into the final third — markets remain suspended until the outcome is public.
  // A long-range effort skips it: the shot comes from where the move stalls.
  var kind = null;
  var runner = last;
  if (long) {
    x = clamp(x, M.longShotMinX, M.longShotMaxX);
    ball = pos(side, x, y);
    st.danger = true;
  } else {
    f += STEP;
    kind = outcome === "penalty" ? pick(st, ["dribble", "through_ball"]) : pick(st, ["through_ball", "dribble", "cross", "through_ball"]);
    runner = kind === "dribble" ? last : attacker(st, side, last);
    var from3 = ball;
    x = outcome === "penalty" ? 86 + rnd(st) * 4 : 74 + rnd(st) * 10;
    y = kind === "cross" ? (y < 32 ? 5 + rnd(st) * 6 : 53 + rnd(st) * 6) : clamp(20 + rnd(st) * 24, 14, 50);
    ball = pos(side, x, y);
    st.danger = true;
    emit(st, out, ctx.at(f), kind, {
      side: side,
      chain: chain,
      p: kind === "dribble" ? runner.name : last.name,
      p2: runner.name,
      from: from3,
      ball: ball,
      text:
        kind === "through_ball"
          ? pick(st, [last.name + " threads a through ball for " + runner.name, "Defence split — " + last.name + " releases " + runner.name])
          : kind === "dribble"
            ? pick(st, [runner.name + " drives at the " + abbr(st, def) + " defence", runner.name + " skips past a challenge"])
            : last.name + " goes wide to " + runner.name + ", who crosses",
      clk: ctx.clk(f),
    });

    if (outcome === "penalty") return penalty(st, out, ctx, side, runner, f + STEP, chain);
  }

  var shooter = kind === "cross" ? attacker(st, side, runner) : runner;
  var shotFrom = kind === "cross" ? pos(side, 84 + rnd(st) * 6, 24 + rnd(st) * 16) : ball;
  if (outcome === "on_target") outcome = rnd(st) < saveChance(st, shooter, def) + (long ? M.longShotSaveBonus : 0) ? "save" : "goal";

  f += STEP;
  st.stats[side].sh += 1;
  var gy = 28.5 + rnd(st) * 7; // goal mouth spans y 28..36
  emit(st, out, ctx.at(f), "shot", {
    side: side,
    chain: chain,
    p: shooter.name,
    from: kind === "cross" ? ball : null,
    ball: shotFrom,
    header: kind === "cross" ? 1 : 0,
    long: long ? 1 : 0,
    text:
      kind === "cross"
        ? shooter.name + " rises to meet it!"
        : long
          ? pick(st, [shooter.name + " tries his luck from distance!", shooter.name + " shoots from range!", shooter.name + " lets one fly from a long way out!"])
          : pick(st, [shooter.name + " shoots!", shooter.name + " lets fly!", shooter.name + " goes for goal"]),
    clk: ctx.clk(f),
  });
  shotResult(st, out, ctx, f + 0.08, side, chain, shooter, shotFrom, gy, outcome, c, false);
}

/**
 * The published result of a real shot at fraction f (its outcome already decided). #219: unless this is already the second
 * shot (`reb`), a save can be parried loose (reboundSave) or a block drop (reboundBlock) to an attacker. That result row
 * carries `loose: 1` and leaves the ball on the spot; markets stay suspended (d stays 1) and rebound() plays the second shot
 * in the same chain. All randomness via rnd(st).
 */
function shotResult(st, out, ctx, f, side, chain, shooter, shotFrom, gy, outcome, c, reb) {
  var def = OTHER[side];
  var gk = keeper(st, def);
  if (outcome === "goal") {
    goal(st, out, ctx, f, side, shooter, gk, chain, [px(side, 100), gy], null);
    return;
  }
  var loose = false;
  var res = { chain: chain, from: shotFrom, clk: ctx.clk(f) };
  if (outcome === "save") {
    st.stats[side].sot += 1;
    st.stats[def].sv += 1;
    loose = !reb && rnd(st) < M.reboundSave;
    res.side = def;
    res.p = gk.name;
    res.p2 = shooter.name;
    res.target = [px(side, 100), gy];
    if (loose) {
      // Parried out in front of goal, where an attacker can get to it first.
      res.ball = pos(side, 87 + rnd(st) * 4, clamp(gy + (gy < 32 ? -1 : 1) * (4 + rnd(st) * 5), 18, 46));
      res.loose = 1;
      res.text = pick(st, [gk.name + " parries " + shooter.name + "'s shot — it's loose!", gk.name + " can only push it out!", "Saved by " + gk.name + ", but he can't hold it!"]);
    } else {
      res.ball = [px(side, 96), Math.round(gy)];
      res.text = pick(st, [gk.name + " saves from " + shooter.name, "Brilliant stop by " + gk.name + "!", gk.name + " gets down to deny " + shooter.name]);
      st.counter = rnd(st) < 0.3 ? def : null;
    }
  } else if (outcome === "block") {
    var blocker = defender(st, def);
    loose = !reb && rnd(st) < M.reboundBlock;
    res.side = def;
    res.p = blocker.name;
    res.p2 = shooter.name;
    if (loose) {
      // It comes back off him and drops to an attacker.
      var along = px(side, shotFrom[0]);
      res.ball = pos(side, clamp(along - 1 - rnd(st) * 3, 62, 86), clamp(shotFrom[1] + (rnd(st) - 0.5) * 8, 12, 52));
      res.loose = 1;
      res.text = pick(st, [blocker.name + " blocks — it drops loose!", blocker.name + " charges it down, the ball spins back out", blocker.name + " gets in the way, but it's not cleared!"]);
    } else {
      res.ball = pos(side, Math.min(px(side, shotFrom[0]) + 5, 93), shotFrom[1]);
      res.text = blocker.name + " blocks " + shooter.name + "'s shot";
    }
  } else if (outcome === "woodwork") {
    var bar = rnd(st) < 0.35;
    res.side = side;
    res.p = shooter.name;
    res.post = bar ? "bar" : gy < 32 ? "left" : "right";
    res.target = [px(side, 100), bar ? 32 : gy < 32 ? 28 : 36];
    res.ball = pos(side, 92, bar ? 32 : gy < 32 ? 24 : 40);
    res.text = bar ? "Off the crossbar! " + shooter.name + " so close" : shooter.name + " hits the post!";
  } else {
    // Wide or over: the commentary and the highlight use the same choice.
    var over = rnd(st) < 0.4;
    var low = rnd(st) < 0.5;
    res.side = side;
    res.p = shooter.name;
    res.high = over ? 1 : 0;
    res.target = [px(side, 100), over ? 29 + rnd(st) * 6 : low ? 22 + rnd(st) * 4 : 38 + rnd(st) * 4];
    res.ball = res.target;
    res.text = over
      ? pick(st, [shooter.name + " fires over the bar", shooter.name + " can't keep it down"])
      : pick(st, [shooter.name + " drags it wide", shooter.name + " pulls it wide of the post"]);
  }
  if (loose) {
    // The danger is not over: markets stay suspended through the second shot, and the attacking side has the ball.
    emit(st, out, ctx.at(f), outcome, res);
    st.ball = res.ball;
    st.bs = side;
    return rebound(st, out, ctx, f, side, chain, outcome === "save" ? REBOUND_GAP.save : REBOUND_GAP.block, c);
  }
  st.danger = false; // the outcome is public with this event, so markets reopen
  emit(st, out, ctx.at(f), outcome, res);
  // save/miss/woodwork hold so the client can show them (shifts the rest of the minute); a block bounces straight back into play
  if (outcome !== "block") ctx.pause += st.timing.resultHoldMs;
  st.ball = res.ball;
  st.bs = def; // keeper / blocker / defender on the loose ball
  // No corners/throw-ins in FootFive: the ball rebounds off the boards and play continues. A miss always leaves the pitch.
  if (outcome === "miss" || (outcome === "block" && rnd(st) < 0.45)) bounce(st, out, ctx, f + 0.06, def, chain);
}

/** #219: minute fractions between a loose save / block and the second shot: its scene plays out first (at 6 s and 15 s minutes). */
var REBOUND_GAP = { save: 0.18, block: 0.13 };

/**
 * #219: the second shot after a parried save or a loose block, from where the ball dropped (st.ball), in the same chain. The
 * gap is inserted into the minute (ctx.pause), so the rest of the minute shifts as for a result hold. Its outcome is decided
 * first: blocked, on target (reboundOn) and then saved (the scrambling keeper: save chance − reboundSaveDrop) or scored, else
 * wide or the woodwork. It never produces a third shot.
 */
function rebound(st, out, ctx, f, side, chain, gap, c) {
  var def = OTHER[side];
  ctx.pause += Math.round(gap * ctx.dur);
  var spot = st.ball;
  var shooter = attacker(st, side);
  var outcome;
  if (rnd(st) < M.blockRate) outcome = "block";
  else if (rnd(st) < c.pOn * M.reboundOn) outcome = rnd(st) < clamp(saveChance(st, shooter, def) - M.reboundSaveDrop, 0.2, 0.8) ? "save" : "goal";
  else outcome = rnd(st) < M.woodworkRate ? "woodwork" : "miss";
  st.stats[side].sh += 1;
  var gy = 28.5 + rnd(st) * 7;
  emit(st, out, ctx.at(f), "shot", {
    side: side,
    chain: chain,
    p: shooter.name,
    from: null,
    ball: [spot[0], spot[1]],
    header: 0,
    long: 0,
    reb: 1,
    text: pick(st, [shooter.name + " follows up!", shooter.name + " pounces on the rebound!", "Second chance — " + shooter.name + " shoots!", shooter.name + " is first to the loose ball!"]),
    clk: ctx.clk(f),
  });
  shotResult(st, out, ctx, f + 0.08, side, chain, shooter, [spot[0], spot[1]], gy, outcome, c, true);
}

/**
 * #218: a failed attack that reaches the final third. `outcome` (tackle / interception) is already decided; this only says where
 * and how the move dies. The progression (x 74–82, the shot path's shapes) is published with markets suspended; the turnover
 * row (same type as before, `stop`: "tackle" | "clear" | "claim") reopens them and leaves the ball with the defending side.
 * `from` on the turnover is where the defender (or keeper) meets the ball: the end of a dribble or through ball, the box point a
 * cross is delivered to. All randomness via rnd(st).
 */
function deepTurnover(st, out, ctx, side, outcome, chain, f, last, x, y, ball) {
  var def = OTHER[side];
  var STEP = 0.11;
  f += STEP;
  var kind = outcome === "tackle" ? pick(st, ["dribble", "through_ball"]) : pick(st, ["cross", "through_ball", "cross"]);
  var stop = outcome === "tackle" ? (rnd(st) < 0.6 ? "tackle" : "clear") : rnd(st) < 0.5 ? "claim" : "clear";
  var runner = kind === "dribble" ? last : attacker(st, side, last);
  var from = ball;
  x = 74 + rnd(st) * 8;
  y = kind === "cross" ? (y < 32 ? 5 + rnd(st) * 6 : 53 + rnd(st) * 6) : clamp(20 + rnd(st) * 24, 14, 50);
  ball = pos(side, x, y);
  st.danger = true;
  emit(st, out, ctx.at(f), kind, {
    side: side,
    chain: chain,
    p: kind === "dribble" ? runner.name : last.name,
    p2: runner.name,
    from: from,
    ball: ball,
    text:
      kind === "through_ball"
        ? pick(st, [last.name + " threads a through ball for " + runner.name, "Defence split — " + last.name + " releases " + runner.name])
        : kind === "dribble"
          ? pick(st, [runner.name + " drives at the " + abbr(st, def) + " defence", runner.name + " skips past a challenge"])
          : last.name + " goes wide to " + runner.name + ", who crosses",
    clk: ctx.clk(f),
  });

  // Where the ball is met: a cross is delivered into the box (the header's spot on the shot path); otherwise at the progression.
  var mx = x;
  var my = y;
  if (kind === "cross") {
    mx = 84 + rnd(st) * 6;
    my = 24 + rnd(st) * 16;
  }
  var meet = pos(side, mx, my);
  var victim = kind === "cross" ? attacker(st, side, runner) : runner;
  var who = stop === "claim" ? keeper(st, def) : defender(st, def);
  var end;
  var text;
  if (stop === "claim") {
    // He comes off his line and gathers it inside his area (x 86–92; the box starts at 85): the cross carrying on a few yards,
    // the through ball running through to him. One draw either way.
    end = pos(side, kind === "cross" ? Math.min(mx + 2 + rnd(st) * 3, 92) : 86 + rnd(st) * 6, my + (32 - my) * 0.3);
    text =
      kind === "cross"
        ? pick(st, [who.name + " comes for the cross and claims it", "Safe hands — " + who.name + " plucks it out of the air", who.name + " rises above " + victim.name + " to catch it"])
        : pick(st, [who.name + " races off his line to gather", who.name + " is out quickly to smother it at " + victim.name + "'s feet", "Too heavy — " + who.name + " collects"]);
  } else if (stop === "clear") {
    // Cleared upfield, where a team-mate collects it.
    end = pos(side, 42 + rnd(st) * 14, clamp(my + (rnd(st) - 0.5) * 30, 8, 56));
    text =
      kind === "cross"
        ? pick(st, [who.name + " heads it clear", who.name + " gets in front of " + victim.name + " and heads it away", "Cleared! " + who.name + " attacks the cross"])
        : pick(st, [who.name + " gets back to clear the danger", who.name + " hacks it clear before " + victim.name + " can shoot", "Cleared! " + who.name + " sweeps it away"]);
  } else {
    // Last-ditch tackle: he slides in as the attacker takes it on, and has it just short of the box.
    end = pos(side, Math.min(mx + 2 + rnd(st) * 3, 84), clamp(my + (rnd(st) - 0.5) * 8, 6, 58));
    text = pick(st, ["Last-ditch tackle! " + who.name + " stops " + victim.name, who.name + " slides in to deny " + victim.name + " at the last", "Great challenge — " + who.name + " takes it off " + victim.name + "'s toe"]);
  }

  // A cross or dribble scene runs longer than a through ball's: the stop waits for it, so the live view never cuts it short.
  f += kind === "through_ball" ? STEP : 0.15;
  st.danger = false; // the turnover is public with this event, so markets reopen
  emit(st, out, ctx.at(f), outcome, {
    side: def,
    chain: chain,
    p: who.name,
    p2: victim.name,
    from: meet,
    ball: end,
    stop: stop,
    text: text,
    clk: ctx.clk(f),
  });
  st.ball = end;
  st.counter = def;
  st.bs = def;
}

/** Ball hits a board and comes back into play; `side` is the team that picks it up. */
function bounce(st, out, ctx, f, side, chain) {
  var wall = rnd(st) < 0.5 ? "side" : "end";
  var hit = wall === "side" ? [clamp(st.ball[0] + Math.round((rnd(st) - 0.5) * 20), 2, 98), rnd(st) < 0.5 ? 0 : 64] : [px(OTHER[side], 100), clamp(st.ball[1] + Math.round((rnd(st) - 0.5) * 24), 4, 60)];
  var p = defender(st, side);
  st.ball = pos(side, 20 + rnd(st) * 20, 10 + rnd(st) * 44);
  st.bs = side;
  emit(st, out, ctx.at(f), "bounce", {
    side: side,
    chain: chain,
    p: p.name,
    from: hit,
    ball: st.ball,
    text: pick(st, ["Off the boards! " + p.name + " collects for " + abbr(st, side), "The ball rattles the " + wall + " board and " + p.name + " brings it back in"]),
    clk: ctx.clk(f),
  });
}

// ---------------------------------------------------------------- cosmetic attempts

/**
 * Spectacle only (more shots, not more goals): now and then, in a minute's spare time after its last real event, the side
 * in possession tries its luck from distance — blocked or wide — and the ball comes back off the boards to that side, on
 * the spot where real play left it. Rows carry `cos: 1`, no chain, no major/tick, and the last real snapshot with their own
 * clock. They draw only from their own stream, keyed by seed and minute (stable across reloads, nothing persisted), never
 * rnd(st); they read the match but change nothing except the transport counters every row needs (seq, lastAt). They end
 * before nextAt and never touch ctx.pause, so no real event moves; stats, score, danger, markets and outcomes are untouched.
 */
var COS = {
  rate: 0.5, // chance per eligible minute: about six or seven extra attempts a match at an 8 s snapshot (real shots: about 20 after #217–#219; #213, was 0.3)
  minAlong: 45, // the side in possession has the ball at least this far up the pitch (its attacking direction)
  missShare: 0.6, // otherwise blocked
  // Spacing in fractions of a minute, as a real move: after the last real event, to the result, back off the boards, and
  // spare time left before the next real event. The result, missed or blocked, also waits resultHoldMs before the ball comes
  // back, so its WIDE/OVER/BLOCKED scene has time to play.
  lead: 0.14,
  result: 0.08,
  back: 0.06,
  tail: 0.12,
  minRoomMs: 2500, // never squeezed in: fast (test) paces have no room
};
var COS_AFTER = { pass: 1, tackle: 1, interception: 1, bounce: 1 }; // open play; never after a result, card, goal or restart

function cosPick(r, list) {
  return list[Math.floor(r() * list.length) % list.length];
}

function cosWeighted(r, list, weightFn) {
  var total = 0;
  for (var i = 0; i < list.length; i++) total += weightFn(list[i]);
  var x = r() * total;
  for (var j = 0; j < list.length; j++) {
    x -= weightFn(list[j]);
    if (x <= 0) return list[j];
  }
  return list[list.length - 1];
}

function cosmetic(st, out, ctx, first) {
  var last = out[out.length - 1];
  var side = st.bs;
  if (out.length <= first || !COS_AFTER[last.t] || !side || last.side !== side || st.danger) return;
  var home = st.ball;
  var along = px(side, home[0]);
  if (along < COS.minAlong) return;
  var T = st.timing;
  var dur = ctx.dur;
  var room = ctx.t0 + ctx.dur + ctx.pause - st.lastAt; // spare time up to nextAt
  var need = Math.max(COS.minRoomMs, (COS.lead + COS.result + COS.back + COS.tail) * dur + T.resultHoldMs);
  if (room < need) return; // not enough spare time for the whole attempt: nothing is drawn or emitted
  var r = mulberry32(hashSeed(st.seed + ":cos:" + st.minute));
  if (r() >= COS.rate) return;
  var miss = r() < COS.missShare;

  var def = OTHER[side];
  var shooter = cosWeighted(r, outfield(st, side), function (p) {
    return (p.attack || 50) + 10;
  });
  var x = clamp(along + 8 + r() * 12, M.longShotMinX, M.longShotMaxX);
  var y = clamp(home[1] + (r() - 0.5) * 16, 14, 50);
  var shotFrom = pos(side, x, y);
  var t = st.lastAt + COS.lead * dur;
  var clk = function (at) {
    return ctx.clk((at - ctx.t0 - ctx.pause) / dur);
  };
  emit(st, out, t, "shot", {
    side: side,
    p: shooter.name,
    from: null,
    ball: shotFrom,
    header: 0,
    long: 1,
    cos: 1,
    text: cosPick(r, [shooter.name + " tries his luck from distance!", shooter.name + " shoots from range!", shooter.name + " lets one fly from a long way out!"]),
    clk: clk(t),
  });

  t += COS.result * dur;
  var res;
  if (miss) {
    var over = r() < 0.4;
    var low = r() < 0.5;
    var target = [px(side, 100), over ? 29 + r() * 6 : low ? 22 + r() * 4 : 38 + r() * 4];
    res = emit(st, out, t, "miss", {
      side: side,
      p: shooter.name,
      from: shotFrom,
      high: over ? 1 : 0,
      target: target,
      ball: target,
      cos: 1,
      text: over
        ? cosPick(r, [shooter.name + " fires over the bar", shooter.name + " can't keep it down"])
        : cosPick(r, [shooter.name + " drags it wide", shooter.name + " pulls it wide of the post"]),
      clk: clk(t),
    });
  } else {
    var blocker = cosWeighted(r, outfield(st, def), function (p) {
      return (p.defence || 50) + 10;
    });
    res = emit(st, out, t, "block", {
      side: def,
      p: blocker.name,
      p2: shooter.name,
      from: shotFrom,
      ball: pos(side, Math.min(x + 5, 93), shotFrom[1]),
      cos: 1,
      text: blocker.name + " blocks " + shooter.name + "'s shot",
      clk: clk(t),
    });
  }
  t += T.resultHoldMs; // the WIDE/OVER/BLOCKED scene plays before the ball comes back — from spare time, never ctx.pause

  // Back off the boards to the side that had it, on the spot real play left it: the next real event starts there.
  t += COS.back * dur;
  var rb = res.ball;
  var wall = r() < 0.5 ? "side" : "end";
  var hit = wall === "side" ? [clamp(rb[0] + Math.round((r() - 0.5) * 20), 2, 98), r() < 0.5 ? 0 : 64] : [px(side, 100), clamp(rb[1] + Math.round((r() - 0.5) * 24), 4, 60)];
  var p = cosPick(r, outfield(st, side));
  emit(st, out, t, "bounce", {
    side: side,
    p: p.name,
    from: hit,
    ball: [home[0], home[1]],
    cos: 1,
    text: cosPick(r, ["Off the boards! " + p.name + " collects for " + abbr(st, side), "The ball rattles the " + wall + " board and " + p.name + " brings it back in"]),
    clk: clk(t),
  });
}

// ---------------------------------------------------------------- cosmetic half-chances (#215)

/**
 * Spectacle only, like the attempts above: when play has gone a while without a chance, a minute's spare time may carry a
 * half-chance — a cross headed clear, a ball in behind that runs through to the keeper, or a last-ditch slide on the edge of the
 * box. Each ends with the defending side (or keeper) on the ball, who clears it; it comes back off the boards to the side that had
 * it, on the spot real play left it. Three rows (`cross` | `through_ball` | `pass`, then `clearance`, then `bounce`), each with
 * `cos: 1` and `hc` (the kind), no chain, no major/tick, the last real snapshot (danger off) with their own clock. They draw only
 * from their own stream, keyed by seed and minute, never rnd(st); they never touch stats, score, danger, possession, ball or
 * ctx.pause, and end before nextAt, so no real event moves. Their one piece of memory is `st.lastChance`, the minute of the last
 * chance (real shot or penalty, or a cosmetic try or half-chance): presentation only, nothing real ever reads it.
 */
var HC = {
  after: 4, // minutes since the last chance before a half-chance may come (5 before #217 added shots)
  rate: 0.95, // per eligible minute once one is due (0.85 before #217/#213 added shots and cosmetic tries, which count as chances)
  minAlong: 20, // the side in possession has the ball at least this far up the pitch
  kinds: [
    ["head", 0.4],
    ["keeper", 0.3],
    ["slide", 0.3],
  ],
  // Spacing in fractions of a minute: after the last real event, the delivery; then the defending side's answer; then the ball back
  // off the boards; and spare time left before the next real event.
  lead: 0.06,
  step: 0.1,
  back: 0.14,
  tail: 0.1,
  minRoomMs: 2400, // never squeezed in: fast (test) paces have no room
};
var HC_AFTER = { pass: 1, tackle: 1, interception: 1, bounce: 1 }; // real open play only; never after a result, card, goal or restart
var HC_CHANCE = { shot: 1, penalty_setup: 1 }; // rows that count as a chance (real or cosmetic) for `st.lastChance`

function halfChance(st, out, ctx, first) {
  emitHalfChance(st, out, ctx, first);
  for (var i = first; i < out.length; i++) if (HC_CHANCE[out[i].t] || (out[i].t === "clearance" && out[i].cos)) st.lastChance = out[i].min;
}

function emitHalfChance(st, out, ctx, first) {
  var last = out[out.length - 1];
  var side = st.bs;
  if (out.length <= first || last.cos || !HC_AFTER[last.t] || !side || last.side !== side || st.danger) return;
  if (st.minute - (st.lastChance || 0) < HC.after) return;
  var home = st.ball;
  if (px(side, home[0]) < HC.minAlong) return;
  var dur = ctx.dur;
  var room = ctx.t0 + ctx.dur + ctx.pause - st.lastAt; // spare time up to nextAt
  if (room < Math.max(HC.minRoomMs, (HC.lead + HC.step + HC.back + HC.tail) * dur)) return; // nothing is drawn or emitted
  var r = mulberry32(hashSeed(st.seed + ":hc:" + st.minute));
  if (r() >= HC.rate) return;
  var kind = cosWeighted(r, HC.kinds, function (k) {
    return k[1];
  })[0];

  var def = OTHER[side];
  var holder = { name: last.t === "pass" ? last.p2 : last.p }; // the real player on the ball
  var mate = cosWeighted(r, outfield(st, side, holder), function (p) {
    return (p.attack || 50) + 10;
  });
  var defender = cosWeighted(r, outfield(st, def), function (p) {
    return (p.defence || 50) + 10;
  });
  var gk = keeper(st, def);
  var t = st.lastAt + HC.lead * dur;
  var clk = function (at) {
    return ctx.clk((at - ctx.t0 - ctx.pause) / dur);
  };
  var row = function (at, type, ev) {
    ev.cos = 1;
    ev.hc = kind;
    ev.clk = clk(at);
    return emit(st, out, at, type, ev);
  };

  var res;
  if (kind === "head") {
    // Out to the wing, crossed in, and a defender heads it away from the box (where the live view's cross drops: 13 from goal).
    var high = home[1] < 32;
    var wing = pos(side, 72 + r() * 8, high ? 6 + r() * 4 : 54 + r() * 4);
    var box = pos(side, 87, high ? 36 : 28);
    row(t, "cross", { side: side, p: holder.name, p2: mate.name, from: [home[0], home[1]], ball: wing, text: holder.name + " goes wide to " + mate.name + ", who crosses" });
    t += HC.step * dur;
    res = row(t, "clearance", {
      side: def,
      p: defender.name,
      p2: mate.name,
      from: box,
      ball: pos(side, 60 + r() * 8, high ? 16 + r() * 10 : 38 + r() * 10),
      text: cosPick(r, ["Headed clear — " + defender.name + " gets there first", "Headed clear by " + defender.name + "!", "Headed clear — " + defender.name + " rises above " + mate.name]),
    });
  } else if (kind === "keeper") {
    // Played in behind, a touch too heavy: it runs on past the runner and the keeper comes out to gather.
    var spot = pos(side, 82 + r() * 4, 22 + r() * 20);
    row(t, "through_ball", { side: side, p: holder.name, p2: mate.name, from: [home[0], home[1]], ball: spot, text: cosPick(r, [holder.name + " tries to slip " + mate.name + " in", holder.name + " looks for " + mate.name + " in behind"]) });
    t += HC.step * dur;
    res = row(t, "clearance", {
      side: def,
      p: gk.name,
      p2: mate.name,
      from: spot,
      ball: pos(side, 94, clamp(32 + (spot[1] - 32) * 0.3, 28, 36)),
      text: cosPick(r, ["Too heavy — " + gk.name + " gathers", "Too heavy for " + mate.name + " — " + gk.name + " comes out to collect"]),
    });
  } else {
    // Played up to a runner, who drives at the box; a defender slides in on the edge of it and comes away with the ball.
    var y = clamp(home[1] + (r() - 0.5) * 16, 20, 44); // in line with the box
    var runAt = pos(side, 68 + r() * 4, y);
    row(t, "pass", { side: side, p: holder.name, p2: mate.name, from: [home[0], home[1]], ball: runAt, text: holder.name + " plays it up to " + mate.name });
    t += HC.step * dur;
    res = row(t, "clearance", {
      side: def,
      p: defender.name,
      p2: mate.name,
      from: runAt,
      ball: pos(side, 74 + r() * 4, clamp(y + (y < 32 ? -1 : 1) * (3 + r() * 4), 10, 54)),
      text: cosPick(r, ["Last-ditch block — " + defender.name + " slides in on " + mate.name, "Last-ditch block! " + defender.name + " gets a toe in on the edge of the box"]),
    });
  }

  // Cleared off the boards, back to the side that had it on the spot real play left it: the next real event starts there.
  t += HC.back * dur;
  var rb = res.ball;
  var hit = [clamp(Math.round((rb[0] + home[0]) / 2 + (r() - 0.5) * 12), 4, 96), rb[1] < 32 ? 0 : 64];
  var p = cosPick(r, outfield(st, side));
  row(t, "bounce", {
    side: side,
    p: p.name,
    from: hit,
    ball: [home[0], home[1]],
    text: (kind === "keeper" ? gk.name + " launches it" : defender.name + " clears") + " — off the boards, " + p.name + " collects for " + abbr(st, side),
  });
}

/** Goal at fraction f of the minute. The clock freezes during the celebration. */
function goal(st, out, ctx, f, side, scorer, gk, chain, target, pen) {
  var T = st.timing;
  if (side === "home") st.score[0] += 1;
  else st.score[1] += 1;
  st.stats[side].sot += 1; // on-target is counted with the result, so the shot's snapshot can't leak it
  var s = ctx.s(f);
  var t = ctx.at(f);
  st.danger = true;
  emit(st, out, t, pen ? "penalty_goal" : "goal", {
    side: side,
    chain: chain,
    p: scorer.name,
    p2: gk.name,
    target: target,
    ball: target,
    pen: pen,
    major: 1,
    text: (pen ? "PENALTY SCORED! " : "GOAL! ") + scorer.name + " scores for " + tname(st, side),
    tick: scoreline(st) + " — " + scorer.name + (pen ? " scores the penalty, " : " scores, ") + ctx.m + "′.",
    clk: { s: s, run: 0 },
  });
  emit(st, out, t + Math.round(T.goalPauseMs * 0.35), "celebration", {
    side: side,
    chain: chain,
    p: scorer.name,
    text: pick(st, [scorer.name + " wheels away to celebrate", tname(st, side) + " mob " + scorer.name, scorer.name + " salutes the travelling fans"]),
    clk: { s: s, run: 0 },
  });
  ctx.pause += T.goalPauseMs;
  st.danger = false;
  st.ball = [50, 32];
  st.bs = OTHER[side];
  st.counter = null;
  emit(st, out, t + T.goalPauseMs, "restart", {
    side: OTHER[side],
    ball: [50, 32],
    text: tname(st, OTHER[side]) + " restart from the centre",
    clk: { s: s, run: 1 },
  });
}

/** Penalty kick: outcome plus a visual plan (column -1..1, height 0..2, keeper dive). */
function penaltyShot(st, taker, gk, scoreRate) {
  var saveRate = clamp(M.penSave + ((gk.defence || 70) - (taker.attack || 70)) * 0.002, 0.08, 0.3);
  var r = rnd(st);
  var outcome = r < scoreRate ? "goal" : r < scoreRate + saveRate ? "save" : rnd(st) < 0.35 ? "woodwork" : "miss";
  var col = pick(st, [-1, -1, 0, 1, 1]);
  var height = rnd(st) < 0.4 ? 1 : 0;
  var dive = pick(st, [-1, 0, 1]);
  var post = null;
  if (outcome === "save") dive = col;
  if (outcome === "goal" && dive === col) {
    if (col === 0) dive = pick(st, [-1, 1]);
    else height = 1; // right way, but beaten by pace and height
  }
  if (outcome === "miss") {
    if (rnd(st) < 0.5) height = 2;
    else col = col === 0 ? pick(st, [-2, 2]) : col * 2;
  }
  if (outcome === "woodwork") {
    if (rnd(st) < 0.35) {
      post = "bar";
      height = 2;
      col = col || pick(st, [-1, 1]);
    } else {
      col = col || pick(st, [-1, 1]);
      post = col < 0 ? "left" : "right";
    }
  }
  return { outcome: outcome, col: col, height: height, dive: dive, post: post, run: pick(st, [0, 1, 2]) };
}

function penalty(st, out, ctx, side, fouled, f, chain) {
  var T = st.timing;
  var def = OTHER[side];
  var offender = defender(st, def);
  var gk = keeper(st, def);
  var taker = outfield(st, side)
    .slice()
    .sort(function (a, b) {
      return (b.attack || 0) - (a.attack || 0);
    })[0];
  st.stats[side].pen += 1;
  st.stats[def].fo += 1;
  var s = ctx.s(f);
  var spot = [px(side, 89), 32];
  st.danger = true;
  var award = emit(st, out, ctx.at(f), "penalty_awarded", {
    side: side,
    chain: chain,
    p: fouled.name,
    p2: offender.name,
    ball: spot,
    major: 1,
    text: "PENALTY to " + tname(st, side) + "! " + fouled.name + " is brought down by " + offender.name,
    tick: vs(st) + " — Penalty awarded to " + tname(st, side) + ".",
    clk: { s: s, run: 0 },
  });
  var shot = penaltyShot(st, taker, gk, M.penScore);
  var tSetup = award.at + T.penAwardMs;
  emit(st, out, tSetup, "penalty_setup", {
    side: side,
    chain: chain,
    p: taker.name,
    p2: gk.name,
    ball: spot,
    text: taker.name + " places the ball. " + gk.name + " waits on the line.",
    clk: { s: s, run: 0 },
  });
  var tKick = tSetup + T.penSetupMs;
  var plan = { col: shot.col, height: shot.height, dive: shot.dive, post: shot.post, run: shot.run, outcome: shot.outcome };
  st.stats[side].sh += 1;
  if (shot.outcome === "save") st.stats[side].sot += 1; // goal() counts its own
  if (shot.outcome === "goal") {
    // Re-anchor the minute so the goal lands at the kick time.
    ctx.pause += tKick - ctx.at(f);
    goal(st, out, ctx, f, side, taker, gk, chain, [px(side, 100), 32 + shot.col * 2.5], plan);
    return;
  }
  if (shot.outcome === "save") st.stats[def].sv += 1;
  var what = shot.outcome === "save" ? "saved" : shot.outcome === "woodwork" ? "woodwork" : "missed";
  var woodText = shot.post === "bar" ? "the bar" : "the post";
  var resEv = emit(st, out, tKick, "penalty_" + what, {
    side: side,
    chain: chain,
    p: taker.name,
    p2: gk.name,
    pen: plan,
    ball: spot,
    major: 1,
    text:
      shot.outcome === "save"
        ? gk.name + " saves " + taker.name + "'s penalty!"
        : shot.outcome === "woodwork"
          ? taker.name + " hits " + woodText + " from the spot!"
          : taker.name + " puts the penalty " + (shot.height === 2 ? "over" : "wide") + "!",
    tick:
      vs(st) +
      " — " +
      (shot.outcome === "save" ? "Penalty saved by " + gk.name + "." : shot.outcome === "woodwork" ? taker.name + " hits " + woodText + " from the spot." : taker.name + " misses the penalty."),
    clk: { s: s, run: 0 },
  });
  st.ball = [px(side, 95), 32];
  st.bs = def;
  st.counter = def;
  st.danger = false;
  emit(st, out, resEv.at + T.penRestartMs, "restart", {
    side: def,
    ball: st.ball,
    text: tname(st, def) + " clear their lines",
    clk: { s: s, run: 1 },
  });
  ctx.pause += resEv.at + T.penRestartMs - ctx.at(f);
}

// ---------------------------------------------------------------- periods

function periodEnd(st, out) {
  var T = st.timing;
  var t = st.nextAt;
  var m = st.minute;
  st.danger = false;
  if (m === 45) {
    st.phase = "half_time";
    emit(st, out, t, "half_time", { text: "Half-time: " + scoreline(st), clk: { s: 2700, run: 0 } });
    st.nextAt = t + T.halfTimeMs;
  } else if (m === 90) {
    if (st.score[0] !== st.score[1]) return finish(st, out, t, "normal");
    st.phase = "et_break";
    emit(st, out, t, "end_of_normal_time", {
      major: 1,
      text: "90 minutes up: " + scoreline(st) + " — extra time to come",
      tick: scoreline(st) + " after 90 minutes — extra time.",
      clk: { s: 5400, run: 0 },
    });
    st.nextAt = t + T.etBreakMs;
  } else if (m === 105) {
    st.phase = "et_half_time";
    emit(st, out, t, "et_half_time", { text: "Extra-time half-time: " + scoreline(st), clk: { s: 6300, run: 0 } });
    st.nextAt = t + T.etHalfTimeMs;
  } else if (m === 120) {
    if (st.score[0] !== st.score[1]) return finish(st, out, t, "aet");
    st.phase = "shootout";
    var first = rnd(st) < 0.5 ? "home" : "away";
    st.so = { h: 0, a: 0, th: 0, ta: 0, first: first, next: first, kicks: [], done: false };
    emit(st, out, t, "shootout_start", {
      side: first,
      major: 1,
      text: "Penalty shootout! " + tname(st, first) + " kick first",
      tick: vs(st) + " — Penalty shootout. " + abbr(st, first) + " kick first.",
    });
    st.nextAt = t + T.shootoutIntroMs;
  }
}

function resume(st, out, type, phase, s, text) {
  st.phase = phase;
  st.ball = [50, 32]; // kick-off from the centre: the first move of the period starts there, not where the last one died
  st.bs = null;
  st.counter = null; // #219: nobody breaks from a kick-off
  emit(st, out, st.nextAt, type, { text: text, clk: { s: s, run: 1 } });
  st.nextAt += st.timing.kickoffHoldMs; // announcement + walk-on before the first play
}

function finish(st, out, t, by) {
  st.winner = by === "pens" ? (st.so.h > st.so.a ? "home" : "away") : st.score[0] > st.score[1] ? "home" : "away";
  st.by = by;
  st.phase = "finished";
  st.danger = false;
  var w = st.winner;
  var soTxt = st.so ? " (" + abbr(st, w) + " win " + Math.max(st.so.h, st.so.a) + "–" + Math.min(st.so.h, st.so.a) + " on penalties)" : "";
  var e = emit(st, out, t, "match_end", {
    side: w,
    major: 1,
    text: "Full-time: " + scoreline(st) + (by === "aet" ? " after extra time" : "") + soTxt + ". " + tname(st, w) + " go through.",
    tick: (by === "aet" ? "AET: " : "FT: ") + scoreline(st) + soTxt + ". " + abbr(st, w) + " go through.",
    clk: { s: st.minute * 60, run: 0 },
  });
  st.finishedAt = e.at;
  st.nextAt = Infinity;
}

// ---------------------------------------------------------------- shootout

function shootoutOrder(st, side) {
  var list = active(st, side);
  var field = list
    .filter(function (p) {
      return p.role !== "gk";
    })
    .sort(function (a, b) {
      return (b.attack || 0) - (a.attack || 0);
    });
  return field.concat(
    list.filter(function (p) {
      return p.role === "gk";
    }),
  );
}

/**
 * Winner side when decided, else null. Five kicks each, ending early when one side
 * can no longer catch up; then sudden death decided only after an equal number of kicks.
 */
function shootoutDecided(h, a, th, ta) {
  if (th <= 5 && ta <= 5) {
    if (h + (5 - th) < a) return "away";
    if (a + (5 - ta) < h) return "home";
    return null;
  }
  if (th === ta && h !== a) return h > a ? "home" : "away";
  return null;
}

function shootoutKick(st, out) {
  var T = st.timing;
  var so = st.so;
  var side = so.next;
  var def = OTHER[side];
  var taken = side === "home" ? so.th : so.ta;
  var order = shootoutOrder(st, side);
  var taker = order[taken % order.length];
  var gk = keeper(st, def);
  var no = taken + 1;
  var sudden = no > 5;
  var nh = so.th + (side === "home" ? 1 : 0);
  var na = so.ta + (side === "away" ? 1 : 0);
  var ifMiss = shootoutDecided(so.h, so.a, nh, na);
  var ifGoal = shootoutDecided(so.h + (side === "home" ? 1 : 0), so.a + (side === "away" ? 1 : 0), nh, na);
  var t0 = st.nextAt;
  st.danger = true; // shootout markets stay suspended from setup to result
  emit(st, out, t0, "shootout_setup", {
    side: side,
    p: taker.name,
    p2: gk.name,
    kick: { no: no, sd: sudden ? 1 : 0, must: ifMiss === def ? 1 : 0, win: ifGoal === side ? 1 : 0 },
    text:
      taker.name +
      " steps up for " +
      tname(st, side) +
      (ifGoal === side ? " — score and " + abbr(st, side) + " win it!" : ifMiss === def ? " — must score to stay alive" : sudden ? " — sudden death" : ""),
  });
  var shot = penaltyShot(st, taker, gk, M.shootoutScore);
  var outcome = shot.outcome;
  if (side === "home") {
    so.th += 1;
    if (outcome === "goal") so.h += 1;
  } else {
    so.ta += 1;
    if (outcome === "goal") so.a += 1;
  }
  so.kicks.push({ side: side, taker: taker.name, outcome: outcome });
  var decided = shootoutDecided(so.h, so.a, so.th, so.ta);
  so.next = def;
  if (decided) so.done = true;
  st.danger = false;
  var woodText = shot.post === "bar" ? "the bar" : "the post";
  var res = emit(st, out, t0 + T.shootoutRevealMs, "shootout_kick", {
    side: side,
    p: taker.name,
    p2: gk.name,
    pen: { col: shot.col, height: shot.height, dive: shot.dive, post: shot.post, run: shot.run, outcome: outcome },
    kick: { no: no, sd: sudden ? 1 : 0, outcome: outcome, decisive: decided ? 1 : 0 },
    major: 1,
    text:
      outcome === "goal"
        ? pick(st, [taker.name + " scores!", taker.name + " buries it!", "Cool finish from " + taker.name + "!"])
        : outcome === "save"
          ? gk.name + " saves from " + taker.name + "!"
          : outcome === "woodwork"
            ? taker.name + " hits " + woodText + "!"
            : taker.name + " misses!",
    tick:
      vs(st) +
      " pens " +
      so.h +
      "–" +
      so.a +
      " — " +
      (outcome === "goal" ? taker.name + " scores." : outcome === "save" ? gk.name + " saves from " + taker.name + "." : taker.name + " misses."),
  });
  if (!decided) {
    st.nextAt = t0 + T.shootoutKickMs;
    return;
  }
  var wl = decided === "home" ? so.h + "–" + so.a : so.a + "–" + so.h;
  var end = emit(st, out, res.at + Math.round(T.endMs * 0.6), "shootout_end", {
    side: decided,
    major: 1,
    text: tname(st, decided) + " win the shootout " + wl + "!",
    tick: abbr(st, decided) + " win the shootout " + wl + ".",
  });
  finish(st, out, end.at + T.endMs, "pens");
}

// ---------------------------------------------------------------- driver

function step(st, out) {
  switch (st.phase) {
    case "pre":
      st.phase = "first_half";
      st.bs = "home";
      emit(st, out, st.nextAt, "kickoff", {
        side: "home",
        ball: [50, 32],
        text: "Kick-off! " + tname(st, "home") + " v " + tname(st, "away"),
        clk: { s: 0, run: 1 },
      });
      st.nextAt += st.timing.kickoffHoldMs;
      return;
    case "half_time":
      return resume(st, out, "second_half", "second_half", 2700, "Second half under way");
    case "et_break":
      return resume(st, out, "extra_time", "extra_time_1", 5400, "Extra time under way");
    case "et_half_time":
      return resume(st, out, "et_second_half", "extra_time_2", 6300, "Second period of extra time");
    case "shootout":
      return shootoutKick(st, out);
    default:
      if (LIVE_PHASES.indexOf(st.phase) >= 0) return playMinute(st, out);
      st.nextAt = Infinity;
  }
}

/**
 * Backward compatibility for states persisted before resultHoldMs/kickoffHoldMs
 * existed. Derive the missing fields at the saved time scale (every saved timing
 * field was divided by the same scale k), and re-anchor a null/NaN scheduling
 * cursor from the last published event plus the restart hold — exactly what a
 * non-poisoned resume/kick-off would have produced. Finished matches (nextAt
 * serialized as null from Infinity) and explicit valid fields are left alone.
 */
function hydrateLegacy(st) {
  var T = st.timing;
  if (T) {
    var k = 1;
    if (typeof T.halfTimeMs === "number" && isFinite(T.halfTimeMs) && T.halfTimeMs > 0) {
      k = M.halfTimeMs / T.halfTimeMs;
      if (!(k > 0) || !isFinite(k)) k = 1;
    }
    if (typeof T.resultHoldMs !== "number" || !isFinite(T.resultHoldMs))
      T.resultHoldMs = Math.max(20, Math.round(M.resultHoldMs / k));
    if (typeof T.kickoffHoldMs !== "number" || !isFinite(T.kickoffHoldMs))
      T.kickoffHoldMs = Math.max(20, Math.round(M.kickoffHoldMs / k));
  }
  if (st.phase === "finished") return;
  if ((typeof st.nextAt !== "number" || !isFinite(st.nextAt)) && typeof st.lastAt === "number" && isFinite(st.lastAt)) {
    st.nextAt = st.lastAt + (T && typeof T.kickoffHoldMs === "number" ? T.kickoffHoldMs : 0);
  }
}

/** Simulate every step whose start time is <= now. Returns the new events in order. */
function advanceTo(st, now) {
  hydrateLegacy(st);
  var out = [];
  var guard = 0;
  while (st.phase !== "finished" && st.nextAt <= now && guard++ < 5000) step(st, out);
  return out;
}

/** Queue a manager stance; it applies from the next simulated minute. */
function queueStance(st, side, stance) {
  st.pending[side] = stance;
}

if (typeof module !== "undefined") {
  module.exports = {
    createMatch: createMatch,
    advanceTo: advanceTo,
    queueStance: queueStance,
    buildTiming: buildTiming,
    publicTiming: publicTiming,
    goalRates: goalRates,
    inPlayModel: inPlayModel,
    shootoutDecided: shootoutDecided,
    hashSeed: hashSeed,
    mulberry32: mulberry32,
    LIVE_PHASES: LIVE_PHASES,
  };
}
