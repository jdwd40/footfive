/**
 * Shared records, match/tournament summaries, history APIs.
 */
var tourneyMod;
try {
  tourneyMod = require(__hooks + "/lib/tournament.js");
} catch (e) {
  tourneyMod = require("./tournament.js");
}

function toPbDate(d) {
  var x = d instanceof Date ? d : new Date(d);
  return x.toISOString().replace("T", " ").replace("Z", "") + "Z";
}

function parseJson(v, fb) {
  if (v == null || v === "") return fb;
  if (typeof v === "string") {
    try {
      return JSON.parse(v);
    } catch (_) {
      return fb;
    }
  }
  try {
    return JSON.parse(JSON.stringify(v));
  } catch (_) {
    return v || fb;
  }
}

var PAGE_MESSAGE = "Page must be a whole number from 1";
var PER_PAGE_MESSAGE = "Page size must be a whole number from 1 to 200";
var ROUND_KEYS = ["r16", "qf", "sf", "final"];
// Internal page size when a detail view reads every match of a tournament.
var DETAIL_PAGE = 100;

/** A page/perPage query value: digits only, the default when empty (as admin users). */
function listParam(v, def, max, msg) {
  if (v == null || v === "") return def;
  var s = String(v);
  if (!/^\d{1,7}$/.test(s)) throw new BadRequestError(msg);
  var n = parseInt(s, 10);
  if (n < 1 || n > max) throw new BadRequestError(msg);
  return n;
}

/** Bound clauses joined with AND, or null when there are none. */
function allOf(parts, params) {
  return parts.length ? $dbx.exp(parts.join(" AND "), params) : null;
}

/** One query for the names of the teams on rows[0..count). */
function teamNames($app, rows, count) {
  var names = {};
  var seen = {};
  var marks = [];
  var params = {};
  for (var i = 0; i < count; i++) {
    var t = rows[i].get("team");
    if (!t || Object.prototype.hasOwnProperty.call(seen, t)) continue;
    seen[t] = true;
    params["t" + marks.length] = t;
    marks.push("{:t" + marks.length + "}");
  }
  if (!marks.length) return names;
  try {
    var teams = arrayOf(new Record());
    $app
      .recordQuery("proball_teams")
      .andWhere($dbx.exp("id IN (" + marks.join(",") + ")", params))
      .all(teams);
    for (var j = 0; j < teams.length; j++) names[teams[j].id] = teams[j].get("name");
  } catch (_) {}
  return names;
}

function extractGoalsFromEvents(events) {
  var goals = [];
  for (var i = 0; i < (events || []).length; i++) {
    var e = events[i];
    if (e.type === "goal" || e.type === "penalty_scored") {
      goals.push({
        minute: e.minute,
        team: e.team,
        player: e.player,
        type: e.type,
      });
    }
  }
  return goals;
}

function extractCards(events) {
  var cards = [];
  for (var i = 0; i < (events || []).length; i++) {
    var e = events[i];
    if (e.type === "yellow_card" || e.type === "red_card") {
      cards.push({
        minute: e.minute,
        team: e.team,
        player: e.player,
        type: e.type,
      });
    }
  }
  return cards;
}

/**
 * Upsert compact match summary after fixture completion.
 * `extra` (engine v2): { events (legacy-shaped), wentExtraTime, wentShootout, shootoutKicks, stats }.
 */
function ensureMatchSummary($app, fixture, matchState, roundKey, tournamentId, extra) {
  var fxId = fixture.id;
  var existing = $app.findRecordsByFilter(
    "match_summaries",
    "fixture_id = {:f}",
    "",
    1,
    0,
    { f: fxId },
  );
  if (existing && existing.length) {
    return { record: existing[0], created: false };
  }

  var events = [];
  if (extra) events = extra.events || [];
  else {
    try {
      events = parseJson(matchState.get("events_json"), []);
      if (!Array.isArray(events)) events = [];
    } catch (_) {}
  }

  var state = extra ? {} : parseJson(matchState.get("state_json"), {});
  var home = $app.findRecordById("proball_teams", fixture.get("home_team"));
  var away = $app.findRecordById("proball_teams", fixture.get("away_team"));

  var col = $app.findCollectionByNameOrId("match_summaries");
  var rec = new Record(col);
  rec.set("fixture_id", fxId);
  rec.set("tournament_id", tournamentId || fixture.get("tournament") || "");
  rec.set("round_key", roundKey || "");
  rec.set("slot", fixture.get("slot") || "");
  rec.set("home_team", home.id);
  rec.set("away_team", away.id);
  rec.set("home_name", home.get("name"));
  rec.set("away_name", away.get("name"));
  rec.set("score_home", matchState.get("score_home") || 0);
  rec.set("score_away", matchState.get("score_away") || 0);
  rec.set("shootout_home", matchState.get("shootout_home") || 0);
  rec.set("shootout_away", matchState.get("shootout_away") || 0);
  rec.set("winner_team", matchState.get("winner_team") || "");
  rec.set("went_extra_time", extra ? !!extra.wentExtraTime : !!state.wentExtraTime);
  rec.set("went_shootout", extra ? !!extra.wentShootout : !!(state.wentShootout || matchState.get("shootout_home")));
  rec.set("stats_json", extra ? extra.stats : matchState.get("stats_json") || state.stats || {});
  rec.set("goals_json", extractGoalsFromEvents(events));
  rec.set("cards_json", extractCards(events));
  rec.set("shootout_kicks_json", extra ? extra.shootoutKicks : state.shootoutKicks || []);
  rec.set("coaching_json", {
    home: matchState.get("home_coaching"),
    away: matchState.get("away_coaching"),
  });
  rec.set("completed_at", toPbDate(new Date()));
  rec.set("events_purged", false);
  $app.save(rec);
  return { record: rec, created: true };
}

function ensureTournamentSummary($app, tournament, _fixturesMeta) {
  var tid = tournament.id;
  var existing = $app.findRecordsByFilter(
    "tournament_summaries",
    "tournament_id = {:t}",
    "",
    1,
    0,
    { t: tid },
  );
  if (existing && existing.length) return existing[0];

  var summaries = $app.findRecordsByFilter(
    "match_summaries",
    "tournament_id = {:t}",
    "",
    50,
    0,
    { t: tid },
  );
  var totalGoals = 0;
  var et = 0;
  var so = 0;
  var bracket = [];
  var biggest = null;
  for (var i = 0; i < (summaries || []).length; i++) {
    var s = summaries[i];
    var gh = s.get("score_home") || 0;
    var ga = s.get("score_away") || 0;
    totalGoals += gh + ga;
    if (s.get("went_extra_time")) et++;
    if (s.get("went_shootout")) so++;
    bracket.push({
      slot: s.get("slot"),
      round: s.get("round_key"),
      home: s.get("home_name"),
      away: s.get("away_name"),
      score: gh + "-" + ga,
      pens:
        (s.get("shootout_home") || 0) + "-" + (s.get("shootout_away") || 0),
      winner: s.get("winner_team"),
    });
    var margin = Math.abs(gh - ga);
    if (!biggest || margin > biggest.margin) {
      biggest = {
        margin: margin,
        home: s.get("home_name"),
        away: s.get("away_name"),
        score: gh + "-" + ga,
      };
    }
  }

  var champId = tournament.get("champion_team");
  var champName = "";
  var runner = "";
  var runnerId = "";
  try {
    if (champId) {
      champName = $app.findRecordById("proball_teams", champId).get("name");
    }
    // final fixture for runner-up
    for (var j = 0; j < (summaries || []).length; j++) {
      if (summaries[j].get("round_key") === "final") {
        var w = summaries[j].get("winner_team");
        runnerId =
          w === summaries[j].get("home_team")
            ? summaries[j].get("away_team")
            : summaries[j].get("home_team");
        runner = $app.findRecordById("proball_teams", runnerId).get("name");
      }
    }
  } catch (_) {}

  var col = $app.findCollectionByNameOrId("tournament_summaries");
  var rec = new Record(col);
  rec.set("tournament_id", tid);
  rec.set("number", tournament.get("number") || 0);
  rec.set("champion_team", champId || "");
  rec.set("runner_up_team", runnerId || "");
  rec.set("champion_name", champName);
  rec.set("runner_up_name", runner);
  rec.set("semi_finalists_json", []);
  rec.set("bracket_json", bracket);
  rec.set("total_goals", totalGoals);
  rec.set("extra_time_matches", et);
  rec.set("shootout_matches", so);
  rec.set("highlights_json", { biggestWin: biggest });
  rec.set("completed_at", toPbDate(new Date()));
  $app.save(rec);
  return rec;
}

/** A career stat from a team's global record, 0 when there is no record or value. */
function recordStat(r, key) {
  return r ? r.get(key) || 0 : 0;
}

/** One records-table row for a team and its optional global record (managerName unset). */
function teamRecordRow(team, r) {
  var row = {
    id: team.id,
    name: team.get("name"),
    grade: team.get("grade"),
    badge_key: team.get("badge_key"),
    primary_color: team.get("primary_color"),
    managerId: team.get("manager") || null,
    managerName: null,
    championships: recordStat(r, "championships"),
    wins: recordStat(r, "wins"),
    draws: recordStat(r, "draws"),
    losses: recordStat(r, "losses"),
    played: recordStat(r, "played"),
    goals_for: recordStat(r, "goals_for"),
    goals_against: recordStat(r, "goals_against"),
    shootout_wins: recordStat(r, "shootout_wins"),
    shootout_losses: recordStat(r, "shootout_losses"),
    treasury: team.get("treasury") != null ? team.get("treasury") : 0,
  };
  row.goal_diff = row.goals_for - row.goals_against;
  row.win_pct = row.played
    ? Math.round((row.wins / row.played) * 1000) / 10
    : 0;
  return row;
}

/** The manager's display name; "Manager" when it is blank or the user is missing. */
function managerDisplayName($app, managerId) {
  try {
    return (
      $app.findRecordById("users", managerId).get("display_name") ||
      "Manager"
    );
  } catch (_) {
    return "Manager";
  }
}

/** Records-table rows for the first 20 teams, in sort order. */
function teamRecordRows($app) {
  var teams = $app.findRecordsByFilter("proball_teams", "id != ''", "sort_order", 20, 0);
  var records = $app.findRecordsByFilter("global_team_records", "id != ''", "", 50, 0);
  var byTeam = {};
  for (var i = 0; i < (records || []).length; i++) {
    byTeam[records[i].get("team")] = records[i];
  }
  var list = [];
  for (var t = 0; t < teams.length; t++) {
    var row = teamRecordRow(teams[t], byTeam[teams[t].id]);
    if (row.managerId) row.managerName = managerDisplayName($app, row.managerId);
    list.push(row);
  }
  return list;
}

/** True when row beats the current leader on key (the first row always leads). */
function leadsOn(best, row, key) {
  return !best || row[key] > best[key];
}

/** Best defence: fewest goals conceded among teams that have played; earlier rows win ties. */
function leadsDefence(best, row) {
  return (
    !best ||
    (row.played > 0 &&
      (!best.played || row.goals_against < best.goals_against))
  );
}

/** The team highlight leaders over the records-table rows. */
function teamLeaders(list) {
  var leaders = { mostChamp: null, mostWins: null, mostGoals: null, bestDef: null, mostSO: null };
  for (var t = 0; t < list.length; t++) {
    var row = list[t];
    if (leadsOn(leaders.mostChamp, row, "championships")) leaders.mostChamp = row;
    if (leadsOn(leaders.mostWins, row, "wins")) leaders.mostWins = row;
    if (leadsOn(leaders.mostGoals, row, "goals_for")) leaders.mostGoals = row;
    if (leadsDefence(leaders.bestDef, row)) leaders.bestDef = row;
    if (leadsOn(leaders.mostSO, row, "shootout_wins")) leaders.mostSO = row;
  }
  return leaders;
}

/** The active tournament and its round label, or null when none is active or the query fails. */
function currentTournamentSummary($app) {
  try {
    var act = $app.findRecordsByFilter(
      "shared_tournaments",
      'status = "active"',
      "-number",
      1,
      0,
    );
    if (act && act.length) {
      return {
        id: act[0].id,
        number: act[0].get("number"),
        round: act[0].get("current_round"),
        roundLabel: tourneyMod.ROUND_LABELS[act[0].get("current_round")] || act[0].get("current_round"),
      };
    }
  } catch (_) {}
  return null;
}

/** Up to eight recent champions from summaries already sorted newest first. */
function recentChampions(tournaments) {
  var champions = [];
  for (var c = 0; c < Math.min((tournaments || []).length, 8); c++) {
    champions.push({
      number: tournaments[c].get("number"),
      champion: tournaments[c].get("champion_name"),
      runnerUp: tournaments[c].get("runner_up_name"),
      completedAt: tournaments[c].get("completed_at"),
    });
  }
  return champions;
}

/** Card weight for the most-carded highlight: a red counts as two yellows. */
function cardWeight(pr) {
  return (pr.yellowCards || 0) + (pr.redCards || 0) * 2;
}

/** The player highlight leaders; the top scorer stands in when nobody has a championship lead. */
function playerLeaders(players) {
  var topPlayer = null;
  var topScorer = null;
  var mostCarded = null;
  for (var pi = 0; pi < players.length; pi++) {
    var pr = players[pi];
    if (!topScorer || pr.goals > topScorer.goals) topScorer = pr;
    if (!mostCarded || cardWeight(pr) > cardWeight(mostCarded)) mostCarded = pr;
    if (!topPlayer || pr.championships > (topPlayer.championships || 0))
      topPlayer = pr;
  }
  if (!topPlayer && topScorer) topPlayer = topScorer;
  return { topPlayer: topPlayer, topScorer: topScorer, mostCarded: mostCarded };
}

/** Player leaders from the top scorers; all null when the player records cannot be read. */
function playerHighlights($app) {
  try {
    return playerLeaders(listPlayerRecords($app, { leaders: true }));
  } catch (_) {
    return { topPlayer: null, topScorer: null, mostCarded: null };
  }
}

function recordsOverview($app) {
  var list = teamRecordRows($app);
  var leaders = teamLeaders(list);

  // Permanent summaries are created at completion; the recent list is only a preview.
  var completedTournaments = $app.countRecords("tournament_summaries");
  var tournaments = $app.findRecordsByFilter(
    "tournament_summaries",
    "id != ''",
    "-number",
    20,
    0,
  );
  var current = currentTournamentSummary($app);
  var players = playerHighlights($app);

  return {
    currentTournament: current,
    completedTournaments: completedTournaments,
    highlights: {
      mostChampionships: leaders.mostChamp,
      mostWins: leaders.mostWins,
      mostGoals: leaders.mostGoals,
      bestDefence: leaders.bestDef,
      mostShootoutWins: leaders.mostSO,
      mostSuccessfulPlayer: players.topPlayer,
      leadingScorer: players.topScorer,
      mostCarded: players.mostCarded,
    },
    recentChampions: recentChampions(tournaments),
    teams: list,
  };
}

/** Bound SQL for the archive filters, applied before any limit. */
function archiveFilter(filters) {
  var parts = [];
  var params = {};
  if (filters.tournamentId) {
    parts.push("tournament_id = {:tid}");
    params.tid = String(filters.tournamentId);
  }
  if (filters.roundKey) {
    parts.push("round_key = {:rk}");
    params.rk = String(filters.roundKey);
  }
  if (filters.teamId) {
    parts.push("(home_team = {:team} OR away_team = {:team})");
    params.team = String(filters.teamId);
  }
  if (filters.shootoutOnly) parts.push("went_shootout IS TRUE");
  if (filters.etOnly) parts.push("went_extra_time IS TRUE");
  return allOf(parts, params);
}

function archiveItem(s) {
  return {
    id: s.id,
    fixtureId: s.get("fixture_id"),
    tournamentId: s.get("tournament_id"),
    roundKey: s.get("round_key"),
    slot: s.get("slot"),
    homeName: s.get("home_name"),
    awayName: s.get("away_name"),
    homeTeamId: s.get("home_team"),
    awayTeamId: s.get("away_team"),
    scoreHome: s.get("score_home"),
    scoreAway: s.get("score_away"),
    shootoutHome: s.get("shootout_home"),
    shootoutAway: s.get("shootout_away"),
    winnerTeamId: s.get("winner_team"),
    wentExtraTime: !!s.get("went_extra_time"),
    wentShootout: !!s.get("went_shootout"),
    goals: parseJson(s.get("goals_json"), []),
    cards: parseJson(s.get("cards_json"), []),
    shootoutKicks: parseJson(s.get("shootout_kicks_json"), []),
    eventsPurged: !!s.get("events_purged"),
    completedAt: s.get("completed_at"),
    stats: parseJson(s.get("stats_json"), null),
  };
}

/**
 * One page of the match archive, newest first (completed_at, then id). Filters run in
 * SQL before the limit, so older matches are found; hasMore comes from one extra row.
 */
function matchArchivePage($app, filters, page, perPage) {
  filters = filters || {};
  page = listParam(page, 1, 999999, PAGE_MESSAGE);
  perPage = listParam(perPage, 100, 200, PER_PAGE_MESSAGE);
  var query = $app.recordQuery("match_summaries");
  var where = archiveFilter(filters);
  if (where) query = query.andWhere(where);
  var rows = arrayOf(new Record());
  query
    .orderBy("completed_at DESC", "id ASC")
    .limit(perPage + 1)
    .offset((page - 1) * perPage)
    .all(rows);
  var out = [];
  for (var i = 0; i < rows.length && i < perPage; i++) out.push(archiveItem(rows[i]));
  return { matches: out, page: page, perPage: perPage, hasMore: rows.length > perPage };
}

function listMatchArchive($app, filters) {
  return matchArchivePage($app, filters, 1, 100).matches;
}

/**
 * Every match of one tournament in archive order. Keyset pages (strictly after the last
 * completed_at, id) so no page size or concurrent completion drops or repeats a match.
 */
function allTournamentMatches($app, tournamentId) {
  var out = [];
  var at = null;
  var id = "";
  for (;;) {
    var query = $app
      .recordQuery("match_summaries")
      .andWhere($dbx.exp("tournament_id = {:tid}", { tid: String(tournamentId) }));
    if (at !== null) {
      query = query.andWhere(
        $dbx.exp("(completed_at < {:at} OR (completed_at = {:at} AND id > {:id}))", { at: at, id: id })
      );
    }
    var rows = arrayOf(new Record());
    query.orderBy("completed_at DESC", "id ASC").limit(DETAIL_PAGE).all(rows);
    for (var i = 0; i < rows.length; i++) {
      var nextAt = rows[i].getString("completed_at");
      if (at !== null && !(nextAt < at || (nextAt === at && rows[i].id > id))) {
        throw new Error("match archive cursor did not advance");
      }
      at = nextAt;
      id = rows[i].id;
      out.push(archiveItem(rows[i]));
    }
    if (rows.length < DETAIL_PAGE) return out;
  }
}

/** One page of completed tournaments, newest first (number, then id). */
function tournamentsPage($app, page, perPage) {
  page = listParam(page, 1, 999999, PAGE_MESSAGE);
  perPage = listParam(perPage, 50, 200, PER_PAGE_MESSAGE);
  var rows = arrayOf(new Record());
  $app
    .recordQuery("tournament_summaries")
    .orderBy("number DESC", "id ASC")
    .limit(perPage + 1)
    .offset((page - 1) * perPage)
    .all(rows);
  var out = [];
  for (var i = 0; i < rows.length && i < perPage; i++) {
    var t = rows[i];
    out.push({
      id: t.id,
      tournamentId: t.get("tournament_id"),
      number: t.get("number"),
      champion: t.get("champion_name"),
      runnerUp: t.get("runner_up_name"),
      totalGoals: t.get("total_goals"),
      extraTimeMatches: t.get("extra_time_matches"),
      shootoutMatches: t.get("shootout_matches"),
      bracket: parseJson(t.get("bracket_json"), []),
      highlights: parseJson(t.get("highlights_json"), {}),
      completedAt: t.get("completed_at"),
    });
  }
  return { tournaments: out, page: page, perPage: perPage, hasMore: rows.length > perPage };
}

function listTournaments($app) {
  return tournamentsPage($app, 1, 50).tournaments;
}

/**
 * Upsert permanent player stats from a completed match (idempotent via fixture flag on summary).
 */
function settlePlayerRecordsFromMatch($app, fixture, matchState, extra) {
  var state = extra ? { homePlayers: extra.players.home, awayPlayers: extra.players.away } : parseJson(matchState.get("state_json"), {});
  var events = extra ? extra.events : parseJson(matchState.get("events_json"), []);
  if (!Array.isArray(events)) events = [];
  var sides = [
    { teamId: fixture.get("home_team"), players: state.homePlayers || [] },
    { teamId: fixture.get("away_team"), players: state.awayPlayers || [] },
  ];
  for (var s = 0; s < sides.length; s++) {
    var teamId = sides[s].teamId;
    var plist = sides[s].players || [];
    for (var i = 0; i < plist.length; i++) {
      var p = plist[i];
      if (!p || !p.name) continue;
      var appeared = p.is_starter !== false; // engine usually only lists active; count all present
      if (p.energy == null && p.is_starter === false) appeared = false;
      // Prefer id match when present. An unresolvable player is skipped; a failed
      // query throws so the enclosing settlement transaction rolls back and retries.
      var prec = null;
      if (p.id) {
        var byId = $app.findRecordsByFilter("proball_players", "id = {:id}", "", 1, 0, { id: p.id });
        if (byId && byId.length) prec = byId[0];
      }
      if (!prec) {
        var found = $app.findRecordsByFilter(
          "proball_players",
          "team = {:t} && name = {:n}",
          "",
          1,
          0,
          { t: teamId, n: p.name },
        );
        if (found && found.length) prec = found[0];
      }
      if (!prec) continue;

      var goals = 0;
      var yellows = 0;
      var reds = 0;
      var fouls = 0;
      var penTaken = 0;
      var penScored = 0;
      var penMissed = 0;
      var soTaken = 0;
      var soScored = 0;
      var soMissed = 0;
      for (var e = 0; e < events.length; e++) {
        var ev = events[e];
        if (ev.player !== p.name && !(ev.meta && ev.meta.player === p.name)) continue;
        if (ev.type === "goal") goals++;
        if (ev.type === "penalty_scored") {
          goals++;
          penTaken++;
          penScored++;
        }
        if (ev.type === "penalty_missed" || ev.type === "penalty_saved") {
          penTaken++;
          penMissed++;
        }
        if (ev.type === "yellow_card") yellows++;
        if (ev.type === "red_card") reds++;
        if (ev.type === "foul") fouls++;
        if (ev.type === "shootout_goal") {
          soTaken++;
          soScored++;
        }
        if (ev.type === "shootout_miss" || ev.type === "shootout_save") {
          soTaken++;
          soMissed++;
        }
      }

      var rows = $app.findRecordsByFilter(
        "global_player_records",
        "player = {:p}",
        "",
        1,
        0,
        { p: prec.id },
      );
      var rec;
      if (rows && rows.length) {
        rec = rows[0];
      } else {
        rec = new Record($app.findCollectionByNameOrId("global_player_records"));
        rec.set("player", prec.id);
        rec.set("team", teamId);
        rec.set("player_name", prec.get("name"));
        rec.set("role", prec.get("role"));
        rec.set("appearances", 0);
        rec.set("goals", 0);
        rec.set("fouls", 0);
        rec.set("yellow_cards", 0);
        rec.set("red_cards", 0);
        rec.set("penalties_taken", 0);
        rec.set("penalties_scored", 0);
        rec.set("penalties_missed", 0);
        rec.set("shootout_taken", 0);
        rec.set("shootout_scored", 0);
        rec.set("shootout_missed", 0);
        rec.set("championships", 0);
      }
      if (appeared) rec.set("appearances", (rec.get("appearances") || 0) + 1);
      rec.set("goals", (rec.get("goals") || 0) + goals);
      rec.set("fouls", (rec.get("fouls") || 0) + fouls);
      rec.set("yellow_cards", (rec.get("yellow_cards") || 0) + yellows);
      rec.set("red_cards", (rec.get("red_cards") || 0) + reds);
      rec.set("penalties_taken", (rec.get("penalties_taken") || 0) + penTaken);
      rec.set("penalties_scored", (rec.get("penalties_scored") || 0) + penScored);
      rec.set("penalties_missed", (rec.get("penalties_missed") || 0) + penMissed);
      rec.set("shootout_taken", (rec.get("shootout_taken") || 0) + soTaken);
      rec.set("shootout_scored", (rec.get("shootout_scored") || 0) + soScored);
      rec.set("shootout_missed", (rec.get("shootout_missed") || 0) + soMissed);
      rec.set("player_name", prec.get("name"));
      rec.set("team", teamId);
      rec.set("role", prec.get("role"));
      $app.save(rec);
    }
  }
}

/** Throws on a failed read/save so completeRound's transaction rolls back and retries. */
function awardChampionshipPlayers($app, teamId) {
  var rows = $app.findRecordsByFilter(
    "global_player_records",
    "team = {:t}",
    "",
    20,
    0,
    { t: teamId },
  );
  for (var i = 0; i < (rows || []).length; i++) {
    rows[i].set("championships", (rows[i].get("championships") || 0) + 1);
    $app.save(rows[i]);
  }
}

/**
 * One page of permanent player records, most goals first (goals, then id). Team and role
 * filter in SQL before the limit; team names come from one query for the page.
 */
function playerRecordsPage($app, filters, page, perPage) {
  filters = filters || {};
  page = listParam(page, 1, 999999, PAGE_MESSAGE);
  perPage = listParam(perPage, 200, 200, PER_PAGE_MESSAGE);
  var parts = [];
  var params = {};
  if (filters.teamId) {
    parts.push("team = {:team}");
    params.team = String(filters.teamId);
  }
  if (filters.role) {
    parts.push("role = {:role}");
    params.role = String(filters.role);
  }
  var out = [];
  var rows = arrayOf(new Record());
  try {
    var query = $app.recordQuery("global_player_records");
    var where = allOf(parts, params);
    if (where) query = query.andWhere(where);
    query
      .orderBy("goals DESC", "id ASC")
      .limit(perPage + 1)
      .offset((page - 1) * perPage)
      .all(rows);
  } catch (_) {
    return { players: out, page: page, perPage: perPage, hasMore: false };
  }
  var count = Math.min(rows.length, perPage);
  var names = teamNames($app, rows, count);
  for (var i = 0; i < count; i++) {
    var r = rows[i];
    var apps = r.get("appearances") || 0;
    var goals = r.get("goals") || 0;
    out.push({
      id: r.id,
      playerId: r.get("player"),
      name: r.get("player_name"),
      teamId: r.get("team"),
      teamName: Object.prototype.hasOwnProperty.call(names, r.get("team")) ? names[r.get("team")] : "",
      role: r.get("role"),
      appearances: apps,
      goals: goals,
      goalsPerApp: apps ? Math.round((goals / apps) * 100) / 100 : 0,
      fouls: r.get("fouls") || 0,
      yellowCards: r.get("yellow_cards") || 0,
      redCards: r.get("red_cards") || 0,
      penaltiesTaken: r.get("penalties_taken") || 0,
      penaltiesScored: r.get("penalties_scored") || 0,
      penaltiesMissed: r.get("penalties_missed") || 0,
      shootoutTaken: r.get("shootout_taken") || 0,
      shootoutScored: r.get("shootout_scored") || 0,
      shootoutMissed: r.get("shootout_missed") || 0,
      championships: r.get("championships") || 0,
    });
  }
  return { players: out, page: page, perPage: perPage, hasMore: rows.length > perPage };
}

/** Leaders: the top 25 scorers; otherwise today's first window of 200. */
function listPlayerRecords($app, filters) {
  filters = filters || {};
  return playerRecordsPage($app, filters, 1, filters.leaders ? 25 : 200).players;
}

function userBettingHistory($app, userId) {
  var bets = $app.findRecordsByFilter(
    "shared_bets",
    "user = {:u}",
    "-created",
    100,
    0,
    { u: userId },
  );
  var ledger = [];
  try {
    ledger = $app.findRecordsByFilter(
      "credit_ledger",
      "user = {:u}",
      "-created",
      50,
      0,
      { u: userId },
    );
  } catch (_) {}
  var user = $app.findRecordById("users", userId);
  var list = [];
  var net = 0;
  for (var i = 0; i < (bets || []).length; i++) {
    var b = bets[i];
    var stake = b.get("stake") || 0;
    var odds = b.get("odds") || 1;
    var st = b.get("status");
    var ret = 0;
    if (st === "won") ret = Math.floor(stake * odds);
    if (st === "won") net += ret - stake;
    else if (st === "lost") net -= stake;
    list.push({
      id: b.id,
      fixtureId: b.get("fixture"),
      selectionTeamId: b.get("selection_team"),
      stake: stake,
      odds: odds,
      status: st,
      settled: !!b.get("settled"),
      return: ret,
      created: b.get("created"),
    });
  }
  var led = [];
  for (var j = 0; j < (ledger || []).length; j++) {
    led.push({
      type: ledger[j].get("type"),
      amount: ledger[j].get("amount"),
      description: ledger[j].get("description"),
      created: ledger[j].get("created"),
    });
  }
  return {
    balance: user.get("credits") || 0,
    netBetting: net,
    bets: list,
    ledger: led,
  };
}

function teamDetail($app, teamId) {
  var team = $app.findRecordById("proball_teams", teamId);
  var recRows = $app.findRecordsByFilter(
    "global_team_records",
    "team = {:t}",
    "",
    1,
    0,
    { t: teamId },
  );
  var r = recRows && recRows.length ? recRows[0] : null;
  var managerName = null;
  if (team.get("manager")) {
    try {
      managerName =
        $app.findRecordById("users", team.get("manager")).get("display_name") ||
        "Manager";
    } catch (_) {
      managerName = "Manager";
    }
  }
  var players = $app.findRecordsByFilter(
    "proball_players",
    "team = {:t}",
    "sort_order",
    20,
    0,
    { t: teamId },
  );
  // One query for the whole squad's permanent records instead of one per player
  var recordOf = {};
  if (players && players.length) {
    var marks = [];
    var params = {};
    for (var q = 0; q < players.length; q++) {
      params["p" + q] = players[q].id;
      marks.push("{:p" + q + "}");
    }
    try {
      var prs = arrayOf(new Record());
      $app
        .recordQuery("global_player_records")
        .andWhere($dbx.exp("player IN (" + marks.join(",") + ")", params))
        .all(prs);
      for (var x = 0; x < prs.length; x++) recordOf[prs[x].get("player")] = prs[x];
    } catch (_) {}
  }
  var squad = [];
  for (var i = 0; i < (players || []).length; i++) {
    var p = players[i];
    var pr = Object.prototype.hasOwnProperty.call(recordOf, p.id) ? recordOf[p.id] : null;
    squad.push({
      id: p.id,
      name: p.get("name"),
      role: p.get("role"),
      attack: p.get("attack"),
      defence: p.get("defence"),
      energy: p.get("energy"),
      condition: p.get("condition"),
      is_starter: !!p.get("is_starter"),
      intensity: p.get("intensity"),
      appearances: pr ? pr.get("appearances") || 0 : 0,
      goals: pr ? pr.get("goals") || 0 : 0,
    });
  }
  var recent = matchArchivePage($app, { teamId: teamId }, 1, 12).matches;
  var form = [];
  for (var m = 0; m < Math.min(recent.length, 5); m++) {
    var match = recent[m];
    var won =
      match.winnerTeamId === teamId
        ? "W"
        : match.scoreHome === match.scoreAway && !match.wentShootout
          ? "D"
          : "L";
    if (match.wentShootout) won = match.winnerTeamId === teamId ? "W" : "L";
    form.push(won);
  }
  var finance = [];
  try {
    var led = $app.findRecordsByFilter(
      "team_finance_ledger",
      "team = {:t}",
      "-created",
      15,
      0,
      { t: teamId },
    );
    for (var f = 0; f < (led || []).length; f++) {
      finance.push({
        type: led[f].get("type"),
        amount: led[f].get("amount"),
        description: led[f].get("description"),
        balance_after: led[f].get("balance_after"),
        created: led[f].get("created"),
      });
    }
  } catch (_) {}
  var biggest = null;
  for (var b = 0; b < recent.length; b++) {
    var mm = recent[b];
    var isH = mm.homeTeamId === teamId;
    var gf = isH ? mm.scoreHome : mm.scoreAway;
    var ga = isH ? mm.scoreAway : mm.scoreHome;
    var margin = gf - ga;
    if (margin > 0 && (!biggest || margin > biggest.margin)) {
      biggest = {
        margin: margin,
        score: gf + "-" + ga,
        opponent: isH ? mm.awayName : mm.homeName,
        round: mm.roundKey,
      };
    }
  }
  var tourneys = [];
  try {
    var ts = $app.findRecordsByFilter(
      "tournament_summaries",
      "id != ''",
      "-number",
      20,
      0,
    );
    for (var t = 0; t < (ts || []).length; t++) {
      var champ = ts[t].get("champion_team");
      var runner = ts[t].get("runner_up_team");
      if (champ === teamId || runner === teamId) {
        tourneys.push({
          number: ts[t].get("number"),
          result: champ === teamId ? "Champion" : "Runner-up",
        });
      }
    }
  } catch (_) {}

  return {
    id: team.id,
    name: team.get("name"),
    grade: team.get("grade"),
    badge_key: team.get("badge_key"),
    primary_color: team.get("primary_color"),
    secondary_color: team.get("secondary_color"),
    managerId: team.get("manager") || null,
    managerName: managerName,
    aiControlled: !team.get("manager"),
    treasury: team.get("treasury") != null ? team.get("treasury") : 0,
    battery_count: team.get("battery_count") || 0,
    championships: r ? r.get("championships") || 0 : 0,
    finals_reached: r ? r.get("finals_reached") || 0 : 0,
    played: r ? r.get("played") || 0 : 0,
    wins: r ? r.get("wins") || 0 : 0,
    draws: r ? r.get("draws") || 0 : 0,
    losses: r ? r.get("losses") || 0 : 0,
    goals_for: r ? r.get("goals_for") || 0 : 0,
    goals_against: r ? r.get("goals_against") || 0 : 0,
    shootout_wins: r ? r.get("shootout_wins") || 0 : 0,
    shootout_losses: r ? r.get("shootout_losses") || 0 : 0,
    normal_time_wins: r ? r.get("normal_time_wins") || 0 : 0,
    extra_time_wins: r ? r.get("extra_time_wins") || 0 : 0,
    best_round: r ? r.get("best_round") || "" : "",
    squad: squad,
    recentForm: form,
    recentMatches: recent,
    finance: finance,
    biggestWin: biggest,
    tournamentResults: tourneys,
  };
}

function tournamentDetail($app, tournamentId) {
  var tSum = null;
  try {
    var rows = $app.findRecordsByFilter(
      "tournament_summaries",
      "tournament_id = {:t} || id = {:t}",
      "",
      1,
      0,
      { t: tournamentId },
    );
    if (rows && rows.length) tSum = rows[0];
  } catch (_) {}
  var tournament = null;
  try {
    tournament = $app.findRecordById(
      "shared_tournaments",
      tSum ? tSum.get("tournament_id") : tournamentId,
    );
  } catch (_) {
    try {
      tournament = $app.findRecordById("shared_tournaments", tournamentId);
    } catch (_) {}
  }
  var tid = tournament ? tournament.id : tSum ? tSum.get("tournament_id") : tournamentId;
  var matches = allTournamentMatches($app, tid);
  var byRound = { r16: [], qf: [], sf: [], final: [] };
  for (var i = 0; i < matches.length; i++) {
    var rk = matches[i].roundKey || "";
    if (ROUND_KEYS.indexOf(rk) >= 0) {
      byRound[rk].push(matches[i]);
    } else {
      // Legacy, backfilled or empty round keys
      if (!byRound.other) byRound.other = [];
      byRound.other.push(matches[i]);
    }
  }
  var bracket = tSum ? parseJson(tSum.get("bracket_json"), []) : [];
  if (!bracket.length) {
    for (var k in byRound) {
      if (!Object.prototype.hasOwnProperty.call(byRound, k)) continue;
      for (var j = 0; j < byRound[k].length; j++) {
        var m = byRound[k][j];
        bracket.push({
          slot: m.slot,
          round: m.roundKey,
          home: m.homeName,
          away: m.awayName,
          score: m.scoreHome + "-" + m.scoreAway,
          pens: m.wentShootout
            ? m.shootoutHome + "-" + m.shootoutAway
            : "",
          winner: m.winnerTeamId,
        });
      }
    }
  }
  var topScorer = null;
  var goalMap = {};
  for (var g = 0; g < matches.length; g++) {
    var goals = matches[g].goals || [];
    for (var gi = 0; gi < goals.length; gi++) {
      var pl = goals[gi].player || "Unknown";
      if (pl === "Unknown") continue;
      goalMap[pl] = (goalMap[pl] || 0) + 1;
    }
  }
  for (var name in goalMap) {
    if (!Object.prototype.hasOwnProperty.call(goalMap, name)) continue;
    if (!topScorer || goalMap[name] > topScorer.goals) {
      topScorer = { name: name, goals: goalMap[name] };
    }
  }
  return {
    id: tSum ? tSum.id : tid,
    tournamentId: tid,
    number: tSum
      ? tSum.get("number")
      : tournament
        ? tournament.get("number")
        : 0,
    status: tournament ? tournament.get("status") : "complete",
    champion: tSum ? tSum.get("champion_name") : "",
    runnerUp: tSum ? tSum.get("runner_up_name") : "",
    championTeamId: tSum ? tSum.get("champion_team") : tournament ? tournament.get("champion_team") : null,
    totalGoals: tSum ? tSum.get("total_goals") : 0,
    extraTimeMatches: tSum ? tSum.get("extra_time_matches") : 0,
    shootoutMatches: tSum ? tSum.get("shootout_matches") : 0,
    highlights: tSum ? parseJson(tSum.get("highlights_json"), {}) : {},
    completedAt: tSum ? tSum.get("completed_at") : null,
    bracket: bracket,
    rounds: byRound,
    matches: matches,
    topScorer: topScorer,
  };
}

function matchDetail($app, summaryOrFixtureId) {
  var sum = null;
  try {
    sum = $app.findRecordById("match_summaries", summaryOrFixtureId);
  } catch (_) {}
  if (!sum) {
    var rows = $app.findRecordsByFilter(
      "match_summaries",
      "fixture_id = {:f}",
      "",
      1,
      0,
      { f: summaryOrFixtureId },
    );
    if (rows && rows.length) sum = rows[0];
  }
  var events = [];
  var eventsPurged = true;
  var lineups = { home: null, away: null };
  var fixtureId = sum ? sum.get("fixture_id") : summaryOrFixtureId;
  try {
    var ms = $app.findRecordsByFilter(
      "match_states",
      "fixture = {:f}",
      "",
      1,
      0,
      { f: fixtureId },
    );
    if (ms && ms.length) {
      var raw = parseJson(ms[0].get("events_json"), []);
      if (Array.isArray(raw) && raw.length) {
        events = raw;
        eventsPurged = false;
      }
      var st = parseJson(ms[0].get("state_json"), {});
      lineups = {
        home: st.homePlayers || null,
        away: st.awayPlayers || null,
      };
    }
  } catch (_) {}
  try {
    var fx = $app.findRecordById("shared_fixtures", fixtureId);
    if (!lineups.home) lineups.home = parseJson(fx.get("home_lineup_json"), null);
    if (!lineups.away) lineups.away = parseJson(fx.get("away_lineup_json"), null);
  } catch (_) {}

  if (!sum) {
    return {
      fixtureId: fixtureId,
      missing: true,
      events: events.slice(0, 80),
      eventsPurged: eventsPurged,
      lineups: lineups,
    };
  }
  return {
    id: sum.id,
    fixtureId: sum.get("fixture_id"),
    tournamentId: sum.get("tournament_id"),
    roundKey: sum.get("round_key"),
    slot: sum.get("slot"),
    homeName: sum.get("home_name"),
    awayName: sum.get("away_name"),
    homeTeamId: sum.get("home_team"),
    awayTeamId: sum.get("away_team"),
    scoreHome: sum.get("score_home"),
    scoreAway: sum.get("score_away"),
    shootoutHome: sum.get("shootout_home"),
    shootoutAway: sum.get("shootout_away"),
    winnerTeamId: sum.get("winner_team"),
    wentExtraTime: !!sum.get("went_extra_time"),
    wentShootout: !!sum.get("went_shootout"),
    goals: parseJson(sum.get("goals_json"), []),
    cards: parseJson(sum.get("cards_json"), []),
    shootoutKicks: parseJson(sum.get("shootout_kicks_json"), []),
    coaching: parseJson(sum.get("coaching_json"), {}),
    stats: parseJson(sum.get("stats_json"), null),
    completedAt: sum.get("completed_at"),
    eventsPurged: eventsPurged || !!sum.get("events_purged"),
    events: eventsPurged ? [] : events.slice(0, 100),
    lineups: lineups,
  };
}

if (typeof module !== "undefined") {
  module.exports = {
    ensureMatchSummary: ensureMatchSummary,
    ensureTournamentSummary: ensureTournamentSummary,
    recordsOverview: recordsOverview,
    teamRecordRow: teamRecordRow,
    teamLeaders: teamLeaders,
    recentChampions: recentChampions,
    playerLeaders: playerLeaders,
    listMatchArchive: listMatchArchive,
    matchArchivePage: matchArchivePage,
    listTournaments: listTournaments,
    tournamentsPage: tournamentsPage,
    userBettingHistory: userBettingHistory,
    settlePlayerRecordsFromMatch: settlePlayerRecordsFromMatch,
    awardChampionshipPlayers: awardChampionshipPlayers,
    listPlayerRecords: listPlayerRecords,
    playerRecordsPage: playerRecordsPage,
    teamDetail: teamDetail,
    tournamentDetail: tournamentDetail,
    matchDetail: matchDetail,
  };
}
