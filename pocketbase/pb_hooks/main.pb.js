/// <reference path="../pb_data/types.d.ts" />

/**
 * FootFive Phase 2 — shared 24/7 Proball.
 * IMPORTANT: no outer-scope helpers — PB JSVM drops them.
 */

onBootstrap((e) => {
  // Complete app init first (migrations applied before/with bootstrap in PB 0.28)
  e.next();
  try {
    const svc = require(`${__hooks}/lib/worldService.js`);
    const log = require(`${__hooks}/lib/logger.js`);
    // JSVM has no setTimeout — retry synchronously a few times for empty-DB settle
    let lastErr = "";
    let ok = false;
    for (let n = 0; n < 15; n++) {
      try {
        if (!svc.isSchemaReady($app)) {
          lastErr = "schema_not_ready";
          // brief busy-wait (~50ms) without setTimeout
          const t0 = Date.now();
          while (Date.now() - t0 < 50) {
            // busy-wait
          }
          continue;
        }
        svc.ensureWorld($app);
        log.info("bootstrap_ok", { attempt: n + 1 });
        console.log("[footfive] shared world ready");
        ok = true;
        break;
      } catch (err) {
        lastErr = String(err);
        const t1 = Date.now();
        while (Date.now() - t1 < 50) {
          // busy-wait
        }
      }
    }
    if (!ok) {
      log.error("bootstrap_deferred", {
        message: (lastErr || "unknown").slice(0, 200),
        note: "catch-up will ensureWorld when schema ready",
      });
      console.log(
        "[footfive] world bootstrap deferred (catch-up will finish): " + lastErr,
      );
    }
  } catch (err) {
    console.log("[footfive] world bootstrap: " + err);
  }
});

// Protected account-state/economy fields are server-owned (review F1).
// Any application user — including role=admin — attempting to set them through
// the native users API is REJECTED (no silent pinning). The only exception is
// the trusted PocketBase superuser (server ops CLI). Application-admin changes
// to these fields go through the audited /api/footfive/admin/* routes, which
// write with $app.save() and never traverse these request hooks.
onRecordCreateRequest((e) => {
  if (e.collection.name !== "users") {
    e.next();
    return;
  }
  try {
    if (typeof e.hasSuperuserAuth === "function" && e.hasSuperuserAuth()) {
      e.next();
      return;
    }
  } catch (_) {}
  var createBody = {};
  try {
    createBody = e.requestInfo().body || {};
  } catch (_) {}
  var createProtected = ["role", "disabled", "must_change_password", "credits", "admin_note"];
  for (var ci = 0; ci < createProtected.length; ci++) {
    if (Object.prototype.hasOwnProperty.call(createBody, createProtected[ci])) {
      throw new ForbiddenError("Field " + createProtected[ci] + " is server-owned");
    }
  }
  e.record.set("role", "user");
  // Account-state fields are admin/server-owned; never client-set at signup (review B1)
  e.record.set("disabled", false);
  e.record.set("must_change_password", false);
  try {
    const bal = require(`${__hooks}/lib/balance.js`);
    e.record.set("credits", bal.BALANCE.startingCredits);
  } catch (_) {
    e.record.set("credits", 1000);
  }
  e.next();
}, "users");

onRecordUpdateRequest((e) => {
  if (e.collection.name !== "users") {
    e.next();
    return;
  }
  // PocketBase superuser (server ops CLI) may update roles
  try {
    if (typeof e.hasSuperuserAuth === "function" && e.hasSuperuserAuth()) {
      e.next();
      return;
    }
  } catch (_) {}
  const auth = e.auth;
  // Disabled accounts have no native write access at all (review F2/F3).
  if (auth && auth.get("disabled")) {
    throw new ForbiddenError("Account disabled");
  }
  // Forced-password users cannot bypass via native self-writes: no profile
  // mutation and no native password update (review F2). The only password path
  // is the protected /api/footfive/account/change-password route.
  if (auth && auth.get("must_change_password")) {
    throw new ForbiddenError("Password change required");
  }
  // Reject any protected-field write attempt — present in the payload at all,
  // even with an unchanged value — for every application user, admins included
  // (review F1). Legitimate profile edits only send ordinary fields.
  var body = {};
  try {
    body = e.requestInfo().body || {};
  } catch (_) {}
  var protectedFields = ["role", "disabled", "must_change_password", "credits", "admin_note"];
  for (var i = 0; i < protectedFields.length; i++) {
    if (Object.prototype.hasOwnProperty.call(body, protectedFields[i])) {
      throw new ForbiddenError("Field " + protectedFields[i] + " is server-owned");
    }
  }
  e.next();
}, "users");

// Block disabled accounts from signing in / refreshing tokens.
// Generic message: the native failure is 400 "Failed to authenticate." — never
// reveal that the account exists but is disabled (review B10).
onRecordAuthRequest((e) => {
  try {
    if (e.record && e.record.get("disabled")) {
      throw new BadRequestError("Failed to authenticate.");
    }
  } catch (err) {
    if (err instanceof BadRequestError) throw err;
  }
  e.next();
}, "users");

// Account-state guard for every protected FootFive route (review B1/B2/F2/F3):
// - Disabled accounts get 403 "Account disabled" on EVERY /api/footfive/* route,
//   including the session-discovery/password exceptions below. In practice a
//   disabled account's tokens are revoked on disable (tokenKey rotation), so its
//   old tokens already fail $apis.requireAuth() with 401; this check is the
//   defense-in-depth layer for any token issued before revocation completed.
// - Users with must_change_password get 403 "Password change required" on every
//   protected route except session discovery (/me) and the password change
//   itself — those two are session/necessity exceptions, not business access.
// e.auth is resolved fresh from the DB before this middleware (probed on PB 0.28.4);
// routes without a token are still rejected by their own $apis.requireAuth().
routerUse((e) => {
  var path = "";
  try {
    path = e.request.url.path || "";
  } catch (_) {}
  if (path.indexOf("/api/footfive/") !== 0) return e.next();
  if (
    path === "/api/footfive/health" ||
    path === "/api/footfive/public-scoreboard" ||
    path === "/api/footfive/auth/login"
  ) {
    return e.next();
  }
  var auth = null;
  try {
    auth = e.auth;
  } catch (_) {}
  if (auth && auth.id) {
    // Disabled: rejected even on the /me and change-password exceptions (F3).
    if (auth.get("disabled")) throw new ForbiddenError("Account disabled");
    if (
      path === "/api/footfive/me" ||
      path === "/api/footfive/account/change-password"
    ) {
      return e.next();
    }
    if (auth.get("must_change_password")) {
      throw new ForbiddenError("Password change required");
    }
  }
  return e.next();
});

// Native collection API policy (review B8/D2). One registration per event and
// collection, each callback self-contained (PB JSVM runs it without its outer
// scope). FootFive services write through $app/tx, which never reach these
// request hooks. Null API rules already stop non-superusers on every base
// collection below; these guards keep that so if a rule is ever loosened.
// Application-role admins are ordinary clients here.

// Server-owned game state: no native create/update for anyone, superusers
// included; use the protected FootFive routes.
onRecordCreateRequest(
  function (_e) {
    throw new ForbiddenError("Use protected FootFive routes");
  },
  "proball_teams",
  "match_states",
  "shared_fixtures",
  "shared_bets",
  "global_team_records",
  "global_player_records",
  "match_summaries",
  "tournament_summaries",
  "credit_ledger",
  "team_finance_ledger",
  "proball_players",
  "shared_tournaments",
  "shared_rounds"
);
onRecordUpdateRequest(
  function (_e) {
    throw new ForbiddenError("Use protected FootFive routes");
  },
  "match_states",
  "shared_fixtures",
  "shared_bets",
  "global_team_records",
  "global_player_records",
  "match_summaries",
  "tournament_summaries",
  "credit_ledger",
  "team_finance_ledger",
  "proball_players",
  "shared_tournaments",
  "shared_rounds"
);

// Trusted superuser operations (dashboard, scripts/footfive-admin.mjs) keep
// native access: team updates such as the cleanup manager release, and the
// remaining app collections. Everyone else is denied.
onRecordCreateRequest(
  function (e) {
    if (e.hasSuperuserAuth()) return e.next();
    throw new ForbiddenError("Use protected FootFive routes");
  },
  "admin_audit_logs",
  "app_settings",
  "backfill_runs",
  "coaching_commands",
  "command_charge",
  "match_events",
  "retention_runs",
  "reward_settlements",
  "tactical_scans",
  "world"
);
onRecordUpdateRequest(
  function (e) {
    if (e.hasSuperuserAuth()) return e.next();
    throw new ForbiddenError("Use protected FootFive routes");
  },
  "proball_teams",
  "admin_audit_logs",
  "app_settings",
  "backfill_runs",
  "coaching_commands",
  "command_charge",
  "match_events",
  "retention_runs",
  "reward_settlements",
  "tactical_scans",
  "world"
);

// Native deletes are superuser-only. For users this stops self-delete, which
// would otherwise cascade the account's bets, ledger, Command Charge and scans.
onRecordDeleteRequest(
  function (e) {
    if (e.hasSuperuserAuth()) return e.next();
    throw new ForbiddenError("Use protected FootFive routes");
  },
  "users",
  "proball_teams",
  "match_states",
  "shared_fixtures",
  "shared_bets",
  "global_team_records",
  "global_player_records",
  "match_summaries",
  "tournament_summaries",
  "credit_ledger",
  "team_finance_ledger",
  "proball_players",
  "shared_tournaments",
  "shared_rounds",
  "admin_audit_logs",
  "app_settings",
  "backfill_runs",
  "coaching_commands",
  "command_charge",
  "match_events",
  "retention_runs",
  "reward_settlements",
  "tactical_scans",
  "world"
);

// The world advances on this one-minute cron (which, while a round is live, keeps
// pumping the lease-guarded tick ~1/s for the rest of its minute), the throttled /health designed-tick
// endpoint, admin catch-up and bet placement — never on the read views (issue #17).
// tick() takes the single-flight world lease, so overlapping drivers are safe.
cronAdd("footfive_catchup", "*/1 * * * *", () => {
  const log = require(`${__hooks}/lib/logger.js`);
  const health = require(`${__hooks}/lib/healthService.js`);
  const svc = require(`${__hooks}/lib/worldService.js`);
  const t0 = Date.now();
  try {
    if (!svc.isSchemaReady($app)) return;
    const r = svc.tick($app, Date.now());
    // Pre-v2 rounds could leave bets open on finished fixtures; settle them here
    // (idempotent, bounded per run) rather than on the request-driven tick path.
    const stranded = require(`${__hooks}/lib/bettingService.js`).settleStrandedBets($app, Date.now());
    if (stranded.settled) log.info("stranded_bets_settled", stranded);
    if (stranded.failed) log.error("stranded_bets_failed", stranded);
    health.recordCatchUp($app, { actions: r.actions || [] }, Date.now() - t0, "");
  } catch (err) {
    log.error("catchup_error", { durationMs: Date.now() - t0, message: String(err).slice(0, 200) });
    try {
      health.recordCatchUp($app, {}, Date.now() - t0, String(err).slice(0, 200));
    } catch (_) {}
  }
  // Live pump: while a round is live, keep ticking ~1/s (same lease) for the rest of this
  // minute so match events are published in near real time, not in 60 s batches.
  try {
    if (svc.isSchemaReady($app) && svc.livePumpWanted($app, Date.now())) svc.pumpLive($app, 57000 - (Date.now() - t0));
  } catch (err) {
    log.error("live_pump_error", { message: String(err).slice(0, 200) });
  }
});

// Public health (no secrets)
routerAdd("GET", "/api/footfive/health", (e) => {
  const health = require(`${__hooks}/lib/healthService.js`);
  const svc = require(`${__hooks}/lib/worldService.js`);
  // Like every read: advance the world (throttled). On a fresh DB this creates it,
  // since onBootstrap runs before migrations and the cron only fires each minute.
  if (svc.isSchemaReady($app)) svc.tickIfDue($app);
  return e.json(200, health.publicHealth($app));
});

// Public scoreboard (anonymous, read-only): current/upcoming round with revealed
// scores for external observers such as the app dashboard. Unlike /health this
// route NEVER advances the world — no tickIfDue/ensureWorld/writes, even
// transitively; it answers 503 when no world exists yet instead of creating one.
routerAdd("GET", "/api/footfive/public-scoreboard", (e) => {
  const svc = require(`${__hooks}/lib/worldService.js`);
  try {
    // Live state must never be served stale from a cache.
    e.response.header().set("Cache-Control", "no-store");
  } catch (_) {}
  let view = null;
  try {
    view = svc.publicScoreboard($app);
  } catch (err) {
    console.log("[footfive] public-scoreboard: " + err);
    view = null;
  }
  if (!view) {
    return e.json(503, {
      error: "scoreboard_unavailable",
      message: "No FootFive world is available yet — nothing was created.",
    });
  }
  return e.json(200, view);
});

routerAdd(
  "GET",
  "/api/footfive/server-time",
  (e) => {
    const now = Date.now();
    return e.json(200, { serverTime: new Date(now).toISOString(), serverTimeMs: now });
  },
  $apis.requireAuth(),
);

// Main screen: champion / fixtures / live round. Read-only.
routerAdd(
  "GET",
  "/api/footfive/live",
  (e) => {
    const svc = require(`${__hooks}/lib/worldService.js`);
    try {
      return e.json(200, svc.liveView($app));
    } catch (err) {
      if (svc.isWorldUnavailable(err)) return e.json(503, svc.WORLD_UNAVAILABLE_BODY);
      console.log("[footfive] live: " + err);
      throw new BadRequestError("Live view unavailable");
    }
  },
  $apis.requireAuth(),
);

// Individual match. Read-only. Ascending ?since=<seq> pages; ?through=<ms> holds the publication cutoff.
routerAdd(
  "GET",
  "/api/footfive/match/{fixtureId}",
  (e) => {
    const svc = require(`${__hooks}/lib/worldService.js`);
    const id = e.request.pathValue("fixtureId");
    let since = 0;
    let through;
    try {
      since = parseInt(e.request.url.query().get("since") || "0", 10) || 0;
      const cutoff = e.request.url.query().get("through");
      if (cutoff) through = Number(cutoff);
    } catch (_) {}
    try {
      return e.json(200, svc.matchView($app, id, since, e.auth.id, through));
    } catch (err) {
      if (svc.isWorldUnavailable(err)) return e.json(503, svc.WORLD_UNAVAILABLE_BODY);
      console.log("[footfive] match: " + err);
      throw new NotFoundError("Match not found");
    }
  },
  $apis.requireAuth(),
);

routerAdd(
  "GET",
  "/api/footfive/world",
  (e) => {
    const svc = require(`${__hooks}/lib/worldService.js`);
    try {
      return e.json(200, svc.worldSnapshot($app, e.auth.id));
    } catch (err) {
      if (svc.isWorldUnavailable(err)) return e.json(503, svc.WORLD_UNAVAILABLE_BODY);
      console.log("[footfive] world: " + err);
      throw new BadRequestError("World unavailable");
    }
  },
  $apis.requireAuth(),
);

routerAdd(
  "GET",
  "/api/footfive/teams",
  (e) => {
    const svc = require(`${__hooks}/lib/worldService.js`);
    try {
      return e.json(200, { teams: svc.listTeams($app) });
    } catch (err) {
      if (svc.isWorldUnavailable(err)) return e.json(503, svc.WORLD_UNAVAILABLE_BODY);
      throw err;
    }
  },
  $apis.requireAuth(),
);

routerAdd(
  "POST",
  "/api/footfive/teams/{teamId}/claim",
  (e) => {
    var http = require(__hooks + "/lib/http.js");
    const svc = require(`${__hooks}/lib/worldService.js`);
    try {
      const team = svc.claimTeam($app, e.auth.id, e.request.pathValue("teamId"));
      return e.json(200, { team: svc.teamPublic(team) });
    } catch (err) {
      throw http.fail(err, { route: "POST /api/footfive/teams/{teamId}/claim", fallback: "Could not claim this team" });
    }
  },
  $apis.requireAuth(),
);

routerAdd(
  "POST",
  "/api/footfive/matches/{fixtureId}/coaching",
  (e) => {
    var http = require(__hooks + "/lib/http.js");
    const svc = require(`${__hooks}/lib/worldService.js`);
    var body = http.readBody(e);
    try {
      return e.json(200, svc.setCoaching($app, e.auth.id, e.request.pathValue("fixtureId"), body.stance));
    } catch (err) {
      throw http.fail(err, { route: "POST /api/footfive/matches/{fixtureId}/coaching", fallback: "Could not apply coaching" });
    }
  },
  $apis.requireAuth(),
);

// --- Betting ---
routerAdd(
  "GET",
  "/api/footfive/markets/{fixtureId}",
  (e) => {
    const bet = require(`${__hooks}/lib/bettingService.js`);
    const svc = require(`${__hooks}/lib/worldService.js`);
    try {
      return e.json(200, bet.fixtureMarkets($app, e.auth.id, e.request.pathValue("fixtureId")));
    } catch (err) {
      if (svc.isWorldUnavailable(err)) return e.json(503, svc.WORLD_UNAVAILABLE_BODY);
      throw new NotFoundError("Fixture not found");
    }
  },
  $apis.requireAuth(),
);

routerAdd(
  "GET",
  "/api/footfive/markets",
  (e) => {
    const bet = require(`${__hooks}/lib/bettingService.js`);
    const svc = require(`${__hooks}/lib/worldService.js`);
    try {
      return e.json(200, bet.wideMarkets($app, e.auth.id));
    } catch (err) {
      if (svc.isWorldUnavailable(err)) return e.json(503, svc.WORLD_UNAVAILABLE_BODY);
      throw err;
    }
  },
  $apis.requireAuth(),
);

routerAdd(
  "POST",
  "/api/footfive/bets",
  (e) => {
    var http = require(__hooks + "/lib/http.js");
    const bet = require(`${__hooks}/lib/bettingService.js`);
    var body = http.readBody(e);
    try {
      return e.json(200, bet.placeBet($app, e.auth.id, body));
    } catch (err) {
      throw http.fail(err, { route: "POST /api/footfive/bets", fallback: "Could not place bet" });
    }
  },
  $apis.requireAuth(),
);

routerAdd(
  "GET",
  "/api/footfive/bets/mine",
  (e) => {
    const bet = require(`${__hooks}/lib/bettingService.js`);
    return e.json(200, bet.myBets($app, e.auth.id));
  },
  $apis.requireAuth(),
);

routerAdd(
  "POST",
  "/api/footfive/wallet/topup",
  (e) => {
    var http = require(__hooks + "/lib/http.js");
    const bet = require(`${__hooks}/lib/bettingService.js`);
    try {
      return e.json(200, bet.topUp($app, e.auth.id));
    } catch (err) {
      throw http.fail(err, { route: "POST /api/footfive/wallet/topup", fallback: "Could not top up wallet" });
    }
  },
  $apis.requireAuth(),
);

routerAdd(
  "GET",
  "/api/footfive/admin/ping",
  (e) => {
    if (e.auth.get("role") !== "admin") throw new ForbiddenError("Admin only");
    return e.json(200, { ok: true, admin: e.auth.id });
  },
  $apis.requireAuth(),
);

// --- Team modes ---
routerAdd(
  "POST",
  "/api/footfive/my-team/mode",
  (e) => {
    var http = require(__hooks + "/lib/http.js");
    const mgmt = require(`${__hooks}/lib/managementService.js`);
    var body = http.readBody(e);
    try {
      return e.json(200, mgmt.setMode($app, e.auth.id, body.mode));
    } catch (err) {
      throw http.fail(err, { route: "POST /api/footfive/my-team/mode", fallback: "Could not change mode" });
    }
  },
  $apis.requireAuth(),
);

routerAdd(
  "POST",
  "/api/footfive/my-team/stance",
  (e) => {
    var http = require(__hooks + "/lib/http.js");
    const mgmt = require(`${__hooks}/lib/managementService.js`);
    var body = http.readBody(e);
    try {
      return e.json(200, mgmt.setDefaultStance($app, e.auth.id, body.stance));
    } catch (err) {
      throw http.fail(err, { route: "POST /api/footfive/my-team/stance", fallback: "Could not change stance" });
    }
  },
  $apis.requireAuth(),
);


// --- Phase 3 management ---
routerAdd(
  "GET",
  "/api/footfive/my-team",
  (e) => {
    var http = require(__hooks + "/lib/http.js");
    const auth = e.auth;
    if (!auth || !auth.id) throw new UnauthorizedError("Authentication required");
    const mgmt = require(`${__hooks}/lib/managementService.js`);
    try {
      return e.json(200, mgmt.getSquad($app, auth.id));
    } catch (err) {
      throw http.fail(err, { route: "GET /api/footfive/my-team", fallback: "Team unavailable" });
    }
  },
  $apis.requireAuth(),
);

routerAdd(
  "GET",
  "/api/footfive/my-team/squad",
  (e) => {
    var http = require(__hooks + "/lib/http.js");
    const auth = e.auth;
    if (!auth || !auth.id) throw new UnauthorizedError("Authentication required");
    const mgmt = require(`${__hooks}/lib/managementService.js`);
    try {
      return e.json(200, mgmt.getSquad($app, auth.id));
    } catch (err) {
      throw http.fail(err, { route: "GET /api/footfive/my-team/squad", fallback: "Squad unavailable" });
    }
  },
  $apis.requireAuth(),
);

routerAdd(
  "POST",
  "/api/footfive/my-team/lineup",
  (e) => {
    var http = require(__hooks + "/lib/http.js");
    const auth = e.auth;
    if (!auth || !auth.id) throw new UnauthorizedError("Authentication required");
    const mgmt = require(`${__hooks}/lib/managementService.js`);
    var body = http.readBody(e);
    try {
      // Raw values: omitted or null subs auto-fill; false, 0 or "" are rejected as malformed.
      return e.json(200, mgmt.setLineup($app, auth.id, body.starters, body.subs));
    } catch (err) {
      throw http.fail(err, { route: "POST /api/footfive/my-team/lineup", fallback: "Could not save lineup" });
    }
  },
  $apis.requireAuth(),
);

routerAdd(
  "POST",
  "/api/footfive/my-team/intensity",
  (e) => {
    var http = require(__hooks + "/lib/http.js");
    const auth = e.auth;
    if (!auth || !auth.id) throw new UnauthorizedError("Authentication required");
    const mgmt = require(`${__hooks}/lib/managementService.js`);
    var body = http.readBody(e);
    try {
      return e.json(
        200,
        mgmt.setIntensity($app, auth.id, body.playerId, body.intensity),
      );
    } catch (err) {
      throw http.fail(err, { route: "POST /api/footfive/my-team/intensity", fallback: "Could not change intensity" });
    }
  },
  $apis.requireAuth(),
);

routerAdd(
  "POST",
  "/api/footfive/players/{id}/upgrade",
  (e) => {
    var http = require(__hooks + "/lib/http.js");
    const auth = e.auth;
    if (!auth || !auth.id) throw new UnauthorizedError("Authentication required");
    const mgmt = require(`${__hooks}/lib/managementService.js`);
    const id = e.request.pathValue("id");
    var body = http.readBody(e);
    try {
      return e.json(200, mgmt.upgradePlayer($app, auth.id, id, body.attribute));
    } catch (err) {
      throw http.fail(err, { route: "POST /api/footfive/players/{id}/upgrade", fallback: "Could not upgrade player" });
    }
  },
  $apis.requireAuth(),
);

routerAdd(
  "POST",
  "/api/footfive/team-shop/batteries/buy",
  (e) => {
    var http = require(__hooks + "/lib/http.js");
    const auth = e.auth;
    if (!auth || !auth.id) throw new UnauthorizedError("Authentication required");
    const mgmt = require(`${__hooks}/lib/managementService.js`);
    var body = http.readBody(e);
    try {
      return e.json(200, mgmt.buyBattery($app, auth.id, body.count || 1));
    } catch (err) {
      throw http.fail(err, { route: "POST /api/footfive/team-shop/batteries/buy", fallback: "Could not buy battery" });
    }
  },
  $apis.requireAuth(),
);

routerAdd(
  "POST",
  "/api/footfive/players/{id}/battery",
  (e) => {
    var http = require(__hooks + "/lib/http.js");
    const auth = e.auth;
    if (!auth || !auth.id) throw new UnauthorizedError("Authentication required");
    const mgmt = require(`${__hooks}/lib/managementService.js`);
    const id = e.request.pathValue("id");
    try {
      return e.json(200, mgmt.useBattery($app, auth.id, id));
    } catch (err) {
      throw http.fail(err, { route: "POST /api/footfive/players/{id}/battery", fallback: "Could not use battery" });
    }
  },
  $apis.requireAuth(),
);

routerAdd(
  "POST",
  "/api/footfive/players/{id}/repair",
  (e) => {
    var http = require(__hooks + "/lib/http.js");
    const auth = e.auth;
    if (!auth || !auth.id) throw new UnauthorizedError("Authentication required");
    const mgmt = require(`${__hooks}/lib/managementService.js`);
    const id = e.request.pathValue("id");
    var body = http.readBody(e);
    try {
      return e.json(200, mgmt.repairPlayer($app, auth.id, id, body.points || 25));
    } catch (err) {
      throw http.fail(err, { route: "POST /api/footfive/players/{id}/repair", fallback: "Could not repair player" });
    }
  },
  $apis.requireAuth(),
);

routerAdd(
  "GET",
  "/api/footfive/my-team/finances",
  (e) => {
    var http = require(__hooks + "/lib/http.js");
    const auth = e.auth;
    if (!auth || !auth.id) throw new UnauthorizedError("Authentication required");
    const mgmt = require(`${__hooks}/lib/managementService.js`);
    try {
      return e.json(200, mgmt.teamFinances($app, auth.id, 40));
    } catch (err) {
      throw http.fail(err, { route: "GET /api/footfive/my-team/finances", fallback: "Finances unavailable" });
    }
  },
  $apis.requireAuth(),
);

routerAdd(
  "GET",
  "/api/footfive/command-charge",
  (e) => {
    var http = require(__hooks + "/lib/http.js");
    const auth = e.auth;
    if (!auth || !auth.id) throw new UnauthorizedError("Authentication required");
    const mgmt = require(`${__hooks}/lib/managementService.js`);
    try {
      return e.json(200, mgmt.getCommandChargeState($app, auth.id));
    } catch (err) {
      throw http.fail(err, { route: "GET /api/footfive/command-charge", fallback: "Command Charge unavailable" });
    }
  },
  $apis.requireAuth(),
);

routerAdd(
  "POST",
  "/api/footfive/command-charge/spend",
  (e) => {
    var http = require(__hooks + "/lib/http.js");
    const auth = e.auth;
    if (!auth || !auth.id) throw new UnauthorizedError("Authentication required");
    const mgmt = require(`${__hooks}/lib/managementService.js`);
    var body = http.readBody(e);
    try {
      return e.json(
        200,
        mgmt.commandChargeSpend(
          $app,
          auth.id,
          body.action,
          body.playerId,
          body.fixtureId,
        ),
      );
    } catch (err) {
      throw http.fail(err, { route: "POST /api/footfive/command-charge/spend", fallback: "Could not spend Command Charge" });
    }
  },
  $apis.requireAuth(),
);

routerAdd(
  "GET",
  "/api/footfive/my-team/tactical-scan",
  (e) => {
    var http = require(__hooks + "/lib/http.js");
    const auth = e.auth;
    if (!auth || !auth.id) throw new UnauthorizedError("Authentication required");
    try {
      const rows = $app.findRecordsByFilter(
        "tactical_scans",
        "user = {:u} && consumed != true",
        "-created",
        5,
        0,
        { u: auth.id },
      );
      const list = [];
      for (let i = 0; i < (rows || []).length; i++) {
        list.push({
          id: rows[i].id,
          fixtureId: rows[i].get("fixture_id"),
          report: rows[i].get("report_json"),
          created: rows[i].get("created"),
        });
      }
      return e.json(200, { scans: list });
    } catch (err) {
      throw http.fail(err, { route: "GET /api/footfive/my-team/tactical-scan", fallback: "Tactical scan unavailable" });
    }
  },
  $apis.requireAuth(),
);

// --- Phase 5: records ---
routerAdd(
  "GET",
  "/api/footfive/records/overview",
  (e) => {
    const auth = e.auth;
    if (!auth || !auth.id) throw new UnauthorizedError("Authentication required");
    const rec = require(`${__hooks}/lib/recordsService.js`);
    return e.json(200, rec.recordsOverview($app));
  },
  $apis.requireAuth(),
);

routerAdd(
  "GET",
  "/api/footfive/records/teams",
  (e) => {
    const auth = e.auth;
    if (!auth || !auth.id) throw new UnauthorizedError("Authentication required");
    const rec = require(`${__hooks}/lib/recordsService.js`);
    return e.json(200, { teams: rec.recordsOverview($app).teams });
  },
  $apis.requireAuth(),
);

routerAdd(
  "GET",
  "/api/footfive/records/tournaments",
  (e) => {
    const auth = e.auth;
    if (!auth || !auth.id) throw new UnauthorizedError("Authentication required");
    const rec = require(`${__hooks}/lib/recordsService.js`);
    var page = "";
    var perPage = "";
    try {
      var query = e.request.url.query();
      page = query.get("page") || "";
      perPage = query.get("perPage") || "";
    } catch (_) {}
    return e.json(200, rec.tournamentsPage($app, page, perPage));
  },
  $apis.requireAuth(),
);

routerAdd(
  "GET",
  "/api/footfive/records/matches",
  (e) => {
    const auth = e.auth;
    if (!auth || !auth.id) throw new UnauthorizedError("Authentication required");
    const rec = require(`${__hooks}/lib/recordsService.js`);
    let filters = {};
    var page = "";
    var perPage = "";
    try {
      const q = e.request.url.query();
      if (q.get("tournamentId")) filters.tournamentId = q.get("tournamentId");
      if (q.get("teamId")) filters.teamId = q.get("teamId");
      if (q.get("round")) filters.roundKey = q.get("round");
      if (q.get("shootout") === "1") filters.shootoutOnly = true;
      if (q.get("et") === "1") filters.etOnly = true;
      page = q.get("page") || "";
      perPage = q.get("perPage") || "";
    } catch (_) {}
    return e.json(200, rec.matchArchivePage($app, filters, page, perPage));
  },
  $apis.requireAuth(),
);

routerAdd(
  "GET",
  "/api/footfive/bets/history",
  (e) => {
    const auth = e.auth;
    if (!auth || !auth.id) throw new UnauthorizedError("Authentication required");
    const rec = require(`${__hooks}/lib/recordsService.js`);
    return e.json(200, rec.userBettingHistory($app, auth.id));
  },
  $apis.requireAuth(),
);

routerAdd(
  "GET",
  "/api/footfive/records/players",
  (e) => {
    const auth = e.auth;
    if (!auth || !auth.id) throw new UnauthorizedError("Authentication required");
    const rec = require(`${__hooks}/lib/recordsService.js`);
    let filters = { leaders: true };
    var page = "";
    var perPage = "";
    try {
      const q = e.request.url.query();
      if (q.get("teamId")) filters.teamId = q.get("teamId");
      if (q.get("role")) filters.role = q.get("role");
      if (q.get("all") === "1") filters.leaders = false;
      page = q.get("page") || "";
      perPage = q.get("perPage") || "";
    } catch (_) {}
    // Leaders stay the unpaged top 25; all=1 is the paged full list
    if (filters.leaders) return e.json(200, { players: rec.listPlayerRecords($app, filters) });
    return e.json(200, rec.playerRecordsPage($app, filters, page, perPage));
  },
  $apis.requireAuth(),
);

// --- Phase 5: admin ---
routerAdd(
  "GET",
  "/api/footfive/admin/overview",
  (e) => {
    const auth = e.auth;
    if (!auth || !auth.id) throw new UnauthorizedError("Authentication required");
    const adm = require(`${__hooks}/lib/adminService.js`);
    adm.requireAdmin(auth);
    return e.json(200, adm.overview($app));
  },
  $apis.requireAuth(),
);

routerAdd(
  "GET",
  "/api/footfive/admin/users",
  (e) => {
    const auth = e.auth;
    if (!auth || !auth.id) throw new UnauthorizedError("Authentication required");
    const adm = require(`${__hooks}/lib/adminService.js`);
    adm.requireAdmin(auth);
    let q = "";
    var page = "";
    var perPage = "";
    try {
      var query = e.request.url.query();
      q = query.get("q") || "";
      page = query.get("page") || "";
      perPage = query.get("perPage") || "";
    } catch (_) {}
    return e.json(200, adm.listUsers($app, q, page, perPage));
  },
  $apis.requireAuth(),
);

routerAdd(
  "POST",
  "/api/footfive/admin/users",
  (e) => {
    var http = require(__hooks + "/lib/http.js");
    const auth = e.auth;
    if (!auth || !auth.id) throw new UnauthorizedError("Authentication required");
    const adm = require(`${__hooks}/lib/adminService.js`);
    adm.requireAdmin(auth);
    var body = http.readBody(e);
    try {
      return e.json(200, adm.createUser($app, auth.id, body));
    } catch (err) {
      throw http.fail(err, { route: "POST /api/footfive/admin/users", fallback: "Could not create user" });
    }
  },
  $apis.requireAuth(),
);

routerAdd(
  "POST",
  "/api/footfive/admin/users/{id}/disable",
  (e) => {
    var http = require(__hooks + "/lib/http.js");
    const auth = e.auth;
    if (!auth || !auth.id) throw new UnauthorizedError("Authentication required");
    const adm = require(`${__hooks}/lib/adminService.js`);
    adm.requireAdmin(auth);
    const id = e.request.pathValue("id");
    var body = http.readBody(e);
    return e.json(200, adm.setUserDisabled($app, auth.id, id, true, body.reason || ""));
  },
  $apis.requireAuth(),
);

routerAdd(
  "POST",
  "/api/footfive/admin/users/{id}/enable",
  (e) => {
    var http = require(__hooks + "/lib/http.js");
    const auth = e.auth;
    if (!auth || !auth.id) throw new UnauthorizedError("Authentication required");
    const adm = require(`${__hooks}/lib/adminService.js`);
    adm.requireAdmin(auth);
    const id = e.request.pathValue("id");
    var body = http.readBody(e);
    return e.json(200, adm.setUserDisabled($app, auth.id, id, false, body.reason || ""));
  },
  $apis.requireAuth(),
);

routerAdd(
  "DELETE",
  "/api/footfive/admin/users/{id}",
  (e) => {
    var http = require(__hooks + "/lib/http.js");
    const auth = e.auth;
    if (!auth || !auth.id) throw new UnauthorizedError("Authentication required");
    const adm = require(`${__hooks}/lib/adminService.js`);
    adm.requireAdmin(auth);
    const id = e.request.pathValue("id");
    var body = http.readBody(e);
    try {
      return e.json(200, adm.deleteUser($app, auth.id, id, body.reason || "delete"));
    } catch (err) {
      throw http.fail(err, { route: "DELETE /api/footfive/admin/users/{id}", fallback: "Could not delete user" });
    }
  },
  $apis.requireAuth(),
);

routerAdd(
  "POST",
  "/api/footfive/admin/users/{id}/credits",
  (e) => {
    var http = require(__hooks + "/lib/http.js");
    const auth = e.auth;
    if (!auth || !auth.id) throw new UnauthorizedError("Authentication required");
    const adm = require(`${__hooks}/lib/adminService.js`);
    adm.requireAdmin(auth);
    const id = e.request.pathValue("id");
    var body = http.readBody(e);
    try {
      return e.json(
        200,
        adm.adjustCredits($app, auth.id, id, body.mode || "add", body.amount, body.reason),
      );
    } catch (err) {
      throw http.fail(err, { route: "POST /api/footfive/admin/users/{id}/credits", fallback: "Could not adjust credits" });
    }
  },
  $apis.requireAuth(),
);

routerAdd(
  "POST",
  "/api/footfive/admin/teams/{id}/treasury",
  (e) => {
    var http = require(__hooks + "/lib/http.js");
    const auth = e.auth;
    if (!auth || !auth.id) throw new UnauthorizedError("Authentication required");
    const adm = require(`${__hooks}/lib/adminService.js`);
    adm.requireAdmin(auth);
    const id = e.request.pathValue("id");
    var body = http.readBody(e);
    try {
      return e.json(
        200,
        adm.adjustTreasury($app, auth.id, id, body.mode || "add", body.amount, body.reason),
      );
    } catch (err) {
      throw http.fail(err, { route: "POST /api/footfive/admin/teams/{id}/treasury", fallback: "Could not adjust treasury" });
    }
  },
  $apis.requireAuth(),
);

routerAdd(
  "POST",
  "/api/footfive/admin/teams/{id}/assign",
  (e) => {
    var http = require(__hooks + "/lib/http.js");
    const auth = e.auth;
    if (!auth || !auth.id) throw new UnauthorizedError("Authentication required");
    const adm = require(`${__hooks}/lib/adminService.js`);
    adm.requireAdmin(auth);
    const id = e.request.pathValue("id");
    var body = http.readBody(e);
    try {
      return e.json(200, adm.assignTeam($app, auth.id, id, body.userId, body.reason || ""));
    } catch (err) {
      throw http.fail(err, { route: "POST /api/footfive/admin/teams/{id}/assign", fallback: "Could not assign team" });
    }
  },
  $apis.requireAuth(),
);

routerAdd(
  "POST",
  "/api/footfive/admin/teams/{id}/release",
  (e) => {
    var http = require(__hooks + "/lib/http.js");
    const auth = e.auth;
    if (!auth || !auth.id) throw new UnauthorizedError("Authentication required");
    const adm = require(`${__hooks}/lib/adminService.js`);
    adm.requireAdmin(auth);
    const id = e.request.pathValue("id");
    var body = http.readBody(e);
    return e.json(200, adm.releaseTeam($app, auth.id, id, body.reason || "release"));
  },
  $apis.requireAuth(),
);

routerAdd(
  "POST",
  "/api/footfive/admin/teams/{id}/reset",
  (e) => {
    var http = require(__hooks + "/lib/http.js");
    const auth = e.auth;
    if (!auth || !auth.id) throw new UnauthorizedError("Authentication required");
    const adm = require(`${__hooks}/lib/adminService.js`);
    adm.requireAdmin(auth);
    const id = e.request.pathValue("id");
    var body = http.readBody(e);
    try {
      return e.json(
        200,
        adm.resetTeamOps($app, auth.id, id, body.mode || "energy", body.reason || "reset"),
      );
    } catch (err) {
      throw http.fail(err, { route: "POST /api/footfive/admin/teams/{id}/reset", fallback: "Could not reset team" });
    }
  },
  $apis.requireAuth(),
);

routerAdd(
  "GET",
  "/api/footfive/admin/world",
  (e) => {
    const auth = e.auth;
    if (!auth || !auth.id) throw new UnauthorizedError("Authentication required");
    const adm = require(`${__hooks}/lib/adminService.js`);
    adm.requireAdmin(auth);
    return e.json(200, adm.overview($app));
  },
  $apis.requireAuth(),
);

routerAdd(
  "POST",
  "/api/footfive/admin/world/catch-up",
  (e) => {
    const auth = e.auth;
    if (!auth || !auth.id) throw new UnauthorizedError("Authentication required");
    const adm = require(`${__hooks}/lib/adminService.js`);
    adm.requireAdmin(auth);
    const svc = require(`${__hooks}/lib/worldService.js`);
    const r = svc.catchUpWorld($app);
    adm.audit($app, auth.id, "world_catchup", "world", "main", null, r, "manual", true);
    return e.json(200, r);
  },
  $apis.requireAuth(),
);

routerAdd(
  "POST",
  "/api/footfive/admin/world/pause",
  (e) => {
    const auth = e.auth;
    if (!auth || !auth.id) throw new UnauthorizedError("Authentication required");
    const adm = require(`${__hooks}/lib/adminService.js`);
    adm.requireAdmin(auth);
    return e.json(
      200,
      adm.patchWorldSettings($app, auth.id, { progression_paused: true }, "pause"),
    );
  },
  $apis.requireAuth(),
);

routerAdd(
  "POST",
  "/api/footfive/admin/world/resume",
  (e) => {
    const auth = e.auth;
    if (!auth || !auth.id) throw new UnauthorizedError("Authentication required");
    const adm = require(`${__hooks}/lib/adminService.js`);
    adm.requireAdmin(auth);
    return e.json(
      200,
      adm.patchWorldSettings($app, auth.id, { progression_paused: false }, "resume"),
    );
  },
  $apis.requireAuth(),
);

routerAdd(
  "PATCH",
  "/api/footfive/admin/world/settings",
  (e) => {
    var http = require(__hooks + "/lib/http.js");
    const auth = e.auth;
    if (!auth || !auth.id) throw new UnauthorizedError("Authentication required");
    const adm = require(`${__hooks}/lib/adminService.js`);
    adm.requireAdmin(auth);
    var body = http.readBody(e);
    try {
      return e.json(
        200,
        adm.patchWorldSettings($app, auth.id, body, body.reason || "settings"),
      );
    } catch (err) {
      throw http.fail(err, { route: "PATCH /api/footfive/admin/world/settings", fallback: "Could not update world settings" });
    }
  },
  $apis.requireAuth(),
);

routerAdd(
  "POST",
  "/api/footfive/admin/world/apply-between-round",
  (e) => {
    var http = require(__hooks + "/lib/http.js");
    const auth = e.auth;
    if (!auth || !auth.id) throw new UnauthorizedError("Authentication required");
    const adm = require(`${__hooks}/lib/adminService.js`);
    adm.requireAdmin(auth);
    const svc = require(`${__hooks}/lib/worldService.js`);
    var body = http.readBody(e);
    try {
      return e.json(
        200,
        svc.applyBetweenRoundToWaiting($app, auth.id, body.reason || "apply_between_round"),
      );
    } catch (err) {
      throw http.fail(err, { route: "POST /api/footfive/admin/world/apply-between-round", fallback: "Could not apply between-round setting" });
    }
  },
  $apis.requireAuth(),
);

// Username or email login (does not log passwords)
routerAdd("POST", "/api/footfive/auth/login", (e) => {
  let body = {};
  try {
    body = e.requestInfo().body || {};
  } catch (_) {}
  const identity = String(body.identity || body.email || body.username || "").trim();
  const password = String(body.password || "");
  if (!identity || !password) throw new BadRequestError("identity and password required");
  let authRecord = null;
  try {
    if (identity.indexOf("@") >= 0) {
      authRecord = $app.findAuthRecordByEmail("users", identity);
    } else {
      const rows = $app.findRecordsByFilter(
        "users",
        "username = {:u}",
        "",
        1,
        0,
        { u: identity },
      );
      if (rows && rows.length) authRecord = rows[0];
    }
  } catch (_) {
    authRecord = null;
  }
  if (!authRecord) throw new UnauthorizedError("Invalid credentials");
  // Validate the password BEFORE any account-state check: one generic error for
  // nonexistent identity, wrong password and disabled account alike (review B10).
  if (!authRecord.validatePassword(password)) {
    throw new UnauthorizedError("Invalid credentials");
  }
  if (authRecord.get("disabled")) throw new UnauthorizedError("Invalid credentials");
  return $apis.recordAuthResponse(e, authRecord);
});

routerAdd(
  "GET",
  "/api/footfive/admin/retention",
  (e) => {
    const auth = e.auth;
    if (!auth || !auth.id) throw new UnauthorizedError("Authentication required");
    const adm = require(`${__hooks}/lib/adminService.js`);
    adm.requireAdmin(auth);
    const ret = require(`${__hooks}/lib/retentionService.js`);
    return e.json(200, ret.retentionStatus($app));
  },
  $apis.requireAuth(),
);

routerAdd(
  "POST",
  "/api/footfive/admin/retention/preview",
  (e) => {
    const auth = e.auth;
    if (!auth || !auth.id) throw new UnauthorizedError("Authentication required");
    const adm = require(`${__hooks}/lib/adminService.js`);
    adm.requireAdmin(auth);
    const ret = require(`${__hooks}/lib/retentionService.js`);
    return e.json(200, ret.runRetention($app, { preview: true, adminId: auth.id }));
  },
  $apis.requireAuth(),
);

routerAdd(
  "POST",
  "/api/footfive/admin/retention/run",
  (e) => {
    const auth = e.auth;
    if (!auth || !auth.id) throw new UnauthorizedError("Authentication required");
    const adm = require(`${__hooks}/lib/adminService.js`);
    adm.requireAdmin(auth);
    const ret = require(`${__hooks}/lib/retentionService.js`);
    const r = ret.runRetention($app, { preview: false, adminId: auth.id });
    adm.audit($app, auth.id, "retention_run", "retention", "main", null, r, "manual", true);
    return e.json(200, r);
  },
  $apis.requireAuth(),
);

routerAdd(
  "GET",
  "/api/footfive/admin/audit",
  (e) => {
    const auth = e.auth;
    if (!auth || !auth.id) throw new UnauthorizedError("Authentication required");
    const adm = require(`${__hooks}/lib/adminService.js`);
    adm.requireAdmin(auth);
    return e.json(200, { entries: adm.listAudit($app, {}) });
  },
  $apis.requireAuth(),
);

// Daily retention job ~03:00
cronAdd("footfive_retention_daily", "0 3 * * *", () => {
  try {
    const ret = require(`${__hooks}/lib/retentionService.js`);
    const r = ret.runRetention($app, { preview: false });
    console.log("[footfive] retention " + JSON.stringify(r).slice(0, 200));
  } catch (err) {
    console.log("[footfive] retention error: " + err);
  }
});

// --- Phase 6: detail records ---
routerAdd(
  "GET",
  "/api/footfive/records/teams/{id}",
  (e) => {
    var http = require(__hooks + "/lib/http.js");
    const auth = e.auth;
    if (!auth || !auth.id) throw new UnauthorizedError("Authentication required");
    const rec = require(`${__hooks}/lib/recordsService.js`);
    try {
      return e.json(200, rec.teamDetail($app, e.request.pathValue("id")));
    } catch (err) {
      throw http.fail(err, { route: "GET /api/footfive/records/teams/{id}", fallback: "Team details unavailable", status: 404, notFound: "Team not found" });
    }
  },
  $apis.requireAuth(),
);

routerAdd(
  "GET",
  "/api/footfive/records/tournaments/{id}",
  (e) => {
    var http = require(__hooks + "/lib/http.js");
    const auth = e.auth;
    if (!auth || !auth.id) throw new UnauthorizedError("Authentication required");
    const rec = require(`${__hooks}/lib/recordsService.js`);
    try {
      return e.json(200, rec.tournamentDetail($app, e.request.pathValue("id")));
    } catch (err) {
      throw http.fail(err, { route: "GET /api/footfive/records/tournaments/{id}", fallback: "Tournament details unavailable", status: 404 });
    }
  },
  $apis.requireAuth(),
);

routerAdd(
  "GET",
  "/api/footfive/records/matches/{id}",
  (e) => {
    const auth = e.auth;
    if (!auth || !auth.id) throw new UnauthorizedError("Authentication required");
    const rec = require(`${__hooks}/lib/recordsService.js`);
    return e.json(200, rec.matchDetail($app, e.request.pathValue("id")));
  },
  $apis.requireAuth(),
);

// Admin password reset
routerAdd(
  "POST",
  "/api/footfive/admin/users/{id}/password",
  (e) => {
    var http = require(__hooks + "/lib/http.js");
    const auth = e.auth;
    if (!auth || !auth.id) throw new UnauthorizedError("Authentication required");
    const adm = require(`${__hooks}/lib/adminService.js`);
    adm.requireAdmin(auth);
    const id = e.request.pathValue("id");
    var body = http.readBody(e);
    try {
      return e.json(
        200,
        adm.resetUserPassword($app, auth.id, id, body.password, {
          mustChange: !!body.mustChange,
          reason: body.reason || "admin password reset",
        }),
      );
    } catch (err) {
      throw http.fail(err, { route: "POST /api/footfive/admin/users/{id}/password", fallback: "Could not reset password" });
    }
  },
  $apis.requireAuth(),
);

// Backfill
routerAdd(
  "GET",
  "/api/footfive/admin/backfill/status",
  (e) => {
    const auth = e.auth;
    if (!auth || !auth.id) throw new UnauthorizedError("Authentication required");
    const adm = require(`${__hooks}/lib/adminService.js`);
    adm.requireAdmin(auth);
    const bf = require(`${__hooks}/lib/backfillService.js`);
    return e.json(200, bf.backfillStatus($app));
  },
  $apis.requireAuth(),
);

routerAdd(
  "POST",
  "/api/footfive/admin/backfill/preview",
  (e) => {
    const auth = e.auth;
    if (!auth || !auth.id) throw new UnauthorizedError("Authentication required");
    const adm = require(`${__hooks}/lib/adminService.js`);
    adm.requireAdmin(auth);
    const bf = require(`${__hooks}/lib/backfillService.js`);
    const r = bf.runBackfill($app, { preview: true, adminId: auth.id });
    adm.audit($app, auth.id, "backfill_preview", "backfill", "main", null, r, "preview", true);
    return e.json(200, r);
  },
  $apis.requireAuth(),
);

routerAdd(
  "POST",
  "/api/footfive/admin/backfill/run",
  (e) => {
    const auth = e.auth;
    if (!auth || !auth.id) throw new UnauthorizedError("Authentication required");
    const adm = require(`${__hooks}/lib/adminService.js`);
    adm.requireAdmin(auth);
    const bf = require(`${__hooks}/lib/backfillService.js`);
    const r = bf.runBackfill($app, { preview: false, adminId: auth.id });
    adm.audit($app, auth.id, "backfill_run", "backfill", "main", null, r, "run", true);
    return e.json(200, r);
  },
  $apis.requireAuth(),
);

// Stall recovery
routerAdd(
  "GET",
  "/api/footfive/admin/recovery/status",
  (e) => {
    const auth = e.auth;
    if (!auth || !auth.id) throw new UnauthorizedError("Authentication required");
    const adm = require(`${__hooks}/lib/adminService.js`);
    adm.requireAdmin(auth);
    const recov = require(`${__hooks}/lib/recoveryService.js`);
    return e.json(200, recov.detectStalls($app));
  },
  $apis.requireAuth(),
);

routerAdd(
  "POST",
  "/api/footfive/admin/recovery/run",
  (e) => {
    const auth = e.auth;
    if (!auth || !auth.id) throw new UnauthorizedError("Authentication required");
    const adm = require(`${__hooks}/lib/adminService.js`);
    adm.requireAdmin(auth);
    const recov = require(`${__hooks}/lib/recoveryService.js`);
    const r = recov.recoverAll($app, { preview: false });
    adm.audit($app, auth.id, "recovery_run", "world", "main", null, r, "manual recovery", true);
    return e.json(200, r);
  },
  $apis.requireAuth(),
);

routerAdd(
  "POST",
  "/api/footfive/admin/recovery/clear-lock",
  (e) => {
    const auth = e.auth;
    if (!auth || !auth.id) throw new UnauthorizedError("Authentication required");
    const adm = require(`${__hooks}/lib/adminService.js`);
    adm.requireAdmin(auth);
    const recov = require(`${__hooks}/lib/recoveryService.js`);
    const r = recov.clearWorldLock($app);
    adm.audit($app, auth.id, "clear_world_lock", "world", "main", r.before, r.after, "clear lock", true);
    return e.json(200, r);
  },
  $apis.requireAuth(),
);

routerAdd(
  "POST",
  "/api/footfive/admin/recovery/retry-match/{id}",
  (e) => {
    const auth = e.auth;
    if (!auth || !auth.id) throw new UnauthorizedError("Authentication required");
    const adm = require(`${__hooks}/lib/adminService.js`);
    adm.requireAdmin(auth);
    const recov = require(`${__hooks}/lib/recoveryService.js`);
    const id = e.request.pathValue("id");
    const r = recov.retryMatch($app, id);
    adm.audit($app, auth.id, "retry_match", "fixture", id, null, r, "retry match", true);
    return e.json(200, r);
  },
  $apis.requireAuth(),
);

routerAdd(
  "GET",
  "/api/footfive/admin/health",
  (e) => {
    const auth = e.auth;
    if (!auth || !auth.id) throw new UnauthorizedError("Authentication required");
    const adm = require(`${__hooks}/lib/adminService.js`);
    adm.requireAdmin(auth);
    const health = require(`${__hooks}/lib/healthService.js`);
    return e.json(200, health.adminHealth($app));
  },
  $apis.requireAuth(),
);

/**
 * Authenticated user changes password (required when must_change_password).
 * Body: { currentPassword, newPassword } — never logged.
 */
routerAdd(
  "POST",
  "/api/footfive/account/change-password",
  (e) => {
    var http = require(__hooks + "/lib/http.js");
    const auth = e.auth;
    if (!auth || !auth.id) throw new UnauthorizedError("Authentication required");
    var body = http.readBody(e);
    const currentPassword = body.currentPassword || body.current_password || "";
    const newPassword = body.newPassword || body.new_password || "";
    if (!newPassword || String(newPassword).length < 8) {
      throw new BadRequestError("New password must be at least 8 characters");
    }
    if (newPassword === currentPassword) {
      throw new BadRequestError("New password must differ from current");
    }
    try {
      const rec = $app.findRecordById("users", auth.id);
      if (!currentPassword) {
        throw new BadRequestError("Current password required");
      }
      // PocketBase 0.28 Record.validatePassword
      let valid = false;
      try {
        if (typeof rec.validatePassword === "function") {
          valid = !!rec.validatePassword(currentPassword);
        }
      } catch (_) {
        valid = false;
      }
      if (!valid) {
        throw new BadRequestError("Current password incorrect");
      }
      rec.set("password", newPassword);
      rec.set("passwordConfirm", newPassword);
      rec.set("must_change_password", false);
      // Rotate the tokenKey so other sessions are invalidated. Fail closed:
      // a password change that cannot revoke old tokens must not succeed (F3).
      if (typeof rec.refreshTokenKey === "function") {
        rec.refreshTokenKey();
      } else if (typeof $security !== "undefined" && $security.randomString) {
        rec.set("tokenKey", $security.randomString(50));
      } else {
        throw new BadRequestError("Token rotation unavailable");
      }
      $app.save(rec);
      try {
        const adm = require(`${__hooks}/lib/adminService.js`);
        adm.audit(
          $app,
          auth.id,
          "password_change",
          "users",
          auth.id,
          null,
          { must_change_password: false },
          "user password change",
          true,
        );
      } catch (_) {}
      const log = require(`${__hooks}/lib/logger.js`);
      log.info("password_change", { userId: auth.id, success: true });
      return e.json(200, { ok: true, must_change_password: false });
    } catch (err) {
      throw http.fail(err, { route: "POST /api/footfive/account/change-password", fallback: "Could not change password" });
    }
  },
  $apis.requireAuth(),
);

// Me endpoint includes must_change_password
routerAdd(
  "GET",
  "/api/footfive/me",
  (e) => {
    const auth = e.auth;
    if (!auth || !auth.id) throw new UnauthorizedError("Authentication required");
    const u = $app.findRecordById("users", auth.id);
    return e.json(200, {
      id: u.id,
      email: u.get("email"),
      display_name: u.get("display_name"),
      role: u.get("role") || "user",
      credits: u.get("credits") || 0,
      must_change_password: !!u.get("must_change_password"),
      disabled: !!u.get("disabled"),
    });
  },
  $apis.requireAuth(),
);

