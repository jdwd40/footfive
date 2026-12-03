/**
 * Projections read the existing world; they never create it or repair team setup (issue #236).
 * Runs against a REAL disposable PocketBase (temp data dir, never production data).
 *
 *   node tests/integration/world-reads.mjs
 *
 * Env: WORLD_READS_PB_PORT (default 8312), WORLD_READS_HOOKS (hooks dir under test, default
 * pocketbase/pb_hooks — point it at an older checkout for red-on-base evidence).
 *
 * Covered:
 *   R1 healthy world: /live, /world, /teams, /match, /markets, /markets/{fixture} and the
 *      public scoreboard answer 200 with their usual shapes
 *   R2 stale setup (drifted kit colours; a team without its squad and record): every read
 *      answers 200, serves the rows as stored and changes no row
 *   R3 missing world: every read answers 503 world_unavailable (the scoreboard keeps its
 *      scoreboard_unavailable 503) and creates nothing
 *   R4 catch-up (the designed /health tick) recreates the world and repairs the team setup
 *      and kit colours
 *   R5 bootstrap recreates a missing world and repairs the same stale setup on restart
 *
 * External SQL writes while PocketBase runs happen mid-minute, so the one-minute catch-up
 * cron cannot repair anything between a fault and the reads that must leave it in place.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const PB_BIN = path.join(ROOT, "pocketbase", "pocketbase");
const PORT = Number(process.env.WORLD_READS_PB_PORT || 8312);
const BASE = `http://127.0.0.1:${PORT}`;
const HOOKS = process.env.WORLD_READS_HOOKS || path.join(ROOT, "pocketbase/pb_hooks");
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "ff-world-reads-"));
const DATA = path.join(TMP, "pb_data");

let failures = 0;
function ok(cond, msg, detail = "") {
  if (cond) console.log("  ok -", msg);
  else {
    failures += 1;
    console.error("  FAIL -", msg, detail);
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let child = null;
async function startPb() {
  child = spawn(
    PB_BIN,
    ["serve", `--http=127.0.0.1:${PORT}`, `--dir=${DATA}`, `--hooksDir=${HOOKS}`, `--migrationsDir=${path.join(ROOT, "pocketbase/pb_migrations")}`],
    { env: { ...process.env, FOOTFIVE_TIME_SCALE: "1" }, stdio: ["ignore", "pipe", "pipe"] },
  );
  const logFile = fs.createWriteStream(path.join(TMP, "pb.log"), { flags: "a" });
  child.stdout.pipe(logFile);
  child.stderr.pipe(logFile);
  const t0 = Date.now();
  for (;;) {
    try {
      if ((await fetch(BASE + "/api/health")).status === 200) return;
    } catch {}
    if (Date.now() - t0 > 30000) throw new Error("PocketBase did not become healthy");
    await sleep(200);
  }
}
async function stopPb() {
  if (!child) return;
  const exited = new Promise((r) => child.once("exit", r));
  child.kill("SIGTERM");
  await exited;
  child = null;
}

async function req(pathname, { method = "GET", token, body } = {}) {
  const res = await fetch(BASE + pathname, {
    method,
    headers: { "content-type": "application/json", ...(token ? { authorization: token } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  let data = null;
  try {
    data = await res.json();
  } catch {}
  return { status: res.status, data };
}

function q(sql, ...params) {
  const d = new DatabaseSync(path.join(DATA, "data.db"));
  try {
    return d.prepare(sql).all(...params);
  } finally {
    d.close();
  }
}
function exec(sql, ...params) {
  const d = new DatabaseSync(path.join(DATA, "data.db"));
  try {
    d.prepare(sql).run(...params);
  } finally {
    d.close();
  }
}
const n = (table, where = "1=1", ...p) => q(`select count(*) c from ${table} where ${where}`, ...p)[0].c;

/** Every row a read could plausibly create or repair, for byte-exact comparison. */
const TABLES = ["world", "proball_teams", "proball_players", "global_team_records", "shared_tournaments", "shared_rounds", "shared_fixtures", "match_states", "match_events", "shared_bets", "credit_ledger", "users"];
const rows = () => JSON.stringify(TABLES.map((t) => q(`select * from ${t} order by id`)));

/** Wait until safely inside a minute, so the catch-up cron cannot run before `seconds` pass. */
async function midMinute(seconds = 40) {
  for (;;) {
    const ms = Date.now() % 60000;
    if (ms > 3000 && ms < 57000 - seconds * 1000) return Math.floor(Date.now() / 60000);
    await sleep(400);
  }
}
const sameMinute = (minute) => Math.floor(Date.now() / 60000) === minute && Date.now() % 60000 < 58000;

async function designedTick(until, label, tries = 20) {
  for (let i = 0; i < tries; i++) {
    await req("/api/footfive/health");
    if (until()) return true;
    await sleep(1100);
  }
  throw new Error("designed tick never reached: " + label);
}

async function mkuser() {
  const email = `reads_${Date.now()}@test.local`;
  await req("/api/collections/users/records", { method: "POST", body: { email, password: "testpass99", passwordConfirm: "testpass99", display_name: "reads" } });
  const r = await req("/api/collections/users/auth-with-password", { method: "POST", body: { identity: email, password: "testpass99" } });
  if (r.status !== 200) throw new Error("login failed: " + JSON.stringify(r.data));
  return r.data.token;
}

function routes(fixtureId) {
  return {
    live: "/api/footfive/live",
    world: "/api/footfive/world",
    teams: "/api/footfive/teams",
    match: `/api/footfive/match/${fixtureId}`,
    markets: "/api/footfive/markets",
    fixtureMarkets: `/api/footfive/markets/${fixtureId}`,
    scoreboard: "/api/footfive/public-scoreboard",
  };
}
async function readAll(token, fixtureId) {
  const out = {};
  for (const [name, p] of Object.entries(routes(fixtureId))) out[name] = await req(p, { token: name === "scoreboard" ? undefined : token });
  return out;
}
const statuses = (r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, v.status]));

/** Stale setup: drifted kit colours on one team; another team without its squad and record. */
function makeStale(colourTeam, bareTeam) {
  exec("update proball_teams set primary_color = '#010203', secondary_color = '#040506' where id = ?", colourTeam);
  exec("delete from proball_players where team = ?", bareTeam);
  exec("delete from global_team_records where team = ?", bareTeam);
}

async function main() {
  if (!fs.existsSync(PB_BIN)) throw new Error("missing pocketbase binary at " + PB_BIN);
  console.log(`== world reads ==\nport ${PORT}, hooks ${HOOKS}, tmp ${TMP}`);
  fs.mkdirSync(DATA, { recursive: true });
  await startPb();
  // A fresh DB's world comes from the designed tick (bootstrap runs before migrations).
  await designedTick(() => n("world") === 1 && n("shared_fixtures") === 8, "world and first draw", 40);
  const token = await mkuser();

  // Keep the draw announced and far from kick-off for the whole run (no live pump).
  let minute = await midMinute(10);
  const later = new Date(Date.now() + 2 * 3600000).toISOString().replace("T", " ");
  exec("update world set fixtures_window_minutes = 1440, championship_gap_minutes = 1440 where key = 'main'");
  exec("update shared_rounds set scheduled_at = ?", later);
  exec("update shared_fixtures set scheduled_at = ?", later);
  exec("update shared_tournaments set starts_at = ?", later);

  const fx = q("select * from shared_fixtures order by bracket_index")[0];
  const playing = new Set([fx.home_team, fx.away_team]);
  const teams = q("select * from proball_teams order by sort_order");
  const colourTeam = teams[0];
  const bareTeam = teams.find((t) => !playing.has(t.id) && t.id !== colourTeam.id);
  const squad = n("proball_players", "team = ?", bareTeam.id);
  ok(squad >= 5 && n("global_team_records", "team = ?", bareTeam.id) === 1, `team ${bareTeam.slug} starts whole (${squad} players)`);

  console.log("R1 healthy world");
  const healthy = await readAll(token, fx.id);
  ok(Object.values(healthy).every((r) => r.status === 200), "every view answers 200", JSON.stringify(statuses(healthy)));
  ok(healthy.live.data.mode === "fixtures" && healthy.live.data.fixtures.length === 8 && Array.isArray(healthy.live.data.bracket), "live view shows the announced draw");
  ok(healthy.world.data.tournament && healthy.world.data.activeRound && healthy.world.data.timing, "world view shows the championship and timing");
  ok(healthy.teams.data.teams.length === 16, "teams view lists 16 teams");
  ok(healthy.match.data.fixture && healthy.match.data.fixture.id === fx.id && healthy.match.data.lineups, "match view shows the fixture and lineups");
  ok(healthy.markets.data.markets.some((m) => m.key === "round_first"), "round-wide markets are open");
  ok(healthy.fixtureMarkets.data.fixtureId === fx.id && healthy.fixtureMarkets.data.markets.length > 0, "fixture markets are open");
  ok(healthy.scoreboard.data.state === "fixtures" && healthy.scoreboard.data.fixtures.length === 8, "scoreboard shows the announced draw");
  ok(sameMinute(minute), "setup and healthy reads stayed inside one cron-free minute");

  minute = await midMinute(40);
  console.log("R2 stale setup: reads change no row");
  makeStale(colourTeam.id, bareTeam.id);
  let before = rows();
  const stale = await readAll(token, fx.id);
  ok(Object.values(stale).every((r) => r.status === 200), "every view still answers 200", JSON.stringify(statuses(stale)));
  ok(rows() === before, "no world, team, player, record or championship row changed");
  const served = stale.teams.data.teams.find((t) => t.id === colourTeam.id);
  ok(served && served.primary_color === "#010203" && served.secondary_color === "#040506", "teams view serves the stored colours, unrepaired");
  ok(n("proball_players", "team = ?", bareTeam.id) === 0 && n("global_team_records", "team = ?", bareTeam.id) === 0, "the bare team's squad and record were not rebuilt by a read");

  console.log("R3 missing world: reads are unavailable and create nothing");
  exec("delete from world");
  before = rows();
  const gone = await readAll(token, fx.id);
  for (const name of ["live", "world", "teams", "match", "markets", "fixtureMarkets"]) {
    ok(gone[name].status === 503 && gone[name].data && gone[name].data.error === "world_unavailable", `${name} answers 503 world_unavailable`, JSON.stringify(gone[name]));
  }
  ok(gone.scoreboard.status === 503 && gone.scoreboard.data.error === "scoreboard_unavailable", "scoreboard keeps its 503 scoreboard_unavailable");
  ok(rows() === before && n("world") === 0, "no world created and no team repaired");
  ok(sameMinute(minute), "stale and missing reads stayed inside one cron-free minute");

  console.log("R4 catch-up recreates the world and repairs the setup");
  await designedTick(() => n("world") === 1, "world recreated");
  const fixed = q("select * from proball_teams where id = ?", colourTeam.id)[0];
  ok(fixed.primary_color === colourTeam.primary_color && fixed.secondary_color === colourTeam.secondary_color, "kit colours synchronised back to the template");
  ok(n("proball_players", "team = ?", bareTeam.id) === squad && n("global_team_records", "team = ?", bareTeam.id) === 1, "bare team's squad and record restored");
  const after = await readAll(token, fx.id);
  ok(["live", "world", "teams", "scoreboard"].every((k) => after[k].status === 200), "views answer 200 again", JSON.stringify(statuses(after)));

  console.log("R5 bootstrap recreates the world and repairs the setup");
  minute = await midMinute(20);
  await stopPb();
  makeStale(colourTeam.id, bareTeam.id);
  exec("delete from world");
  await startPb(); // no FootFive request until the checks below
  ok(n("world") === 1, "bootstrap created the missing world");
  const booted = q("select * from proball_teams where id = ?", colourTeam.id)[0];
  ok(booted.primary_color === colourTeam.primary_color && booted.secondary_color === colourTeam.secondary_color, "bootstrap synchronised kit colours");
  ok(n("proball_players", "team = ?", bareTeam.id) === squad && n("global_team_records", "team = ?", bareTeam.id) === 1, "bootstrap restored the bare team's squad and record");
  ok(sameMinute(minute), "bootstrap checks ran before any catch-up cron");
}

try {
  await main();
} catch (err) {
  failures += 1;
  console.error("  FAIL - aborted:", err);
} finally {
  await stopPb();
  if (failures) console.error(`pb log kept at ${path.join(TMP, "pb.log")}`);
  else fs.rmSync(TMP, { recursive: true, force: true });
}
console.log(failures ? `\n${failures} failure(s)` : "\nall passed");
process.exit(failures ? 1 : 0);
