import { footfiveApi } from "../../lib/pocketbase";
import { healthStatusClass, matchSpanEstimate } from "./adminHelpers";
import type { AdminRow, AdminRun, AdminTiming } from "./useAdminData";

export function HealthSection({ health }: { health: AdminRow }) {
  return (
    <section
      className="glass rounded-2xl p-4 text-sm"
      data-testid="admin-health"
    >
      <div className="mb-2 flex items-center justify-between">
        <p className="text-[11px] uppercase tracking-widest text-muted">
          System health
        </p>
        <span
          className={healthStatusClass(health.status)}
          data-testid="health-status"
        >
          {String(health.status)}
        </span>
      </div>
      <div className="grid grid-cols-2 gap-2 text-xs">
        <div>
          Live FX{" "}
          <span className="text-cyan">{String(health.liveFixtures)}</span>
        </div>
        <div>
          Stalled{" "}
          <span className="text-cyan">{String(health.stalledFixtures)}</span>
        </div>
        <div className="col-span-2 text-muted">
          Last catch-up: {String(health.lastCatchUpAt || "—")}
          {health.lastCatchUpDurationMs != null
            ? ` (${String(health.lastCatchUpDurationMs)}ms)`
            : ""}
        </div>
        {health.lastCatchUpError ? (
          <div className="col-span-2 text-magenta">
            {String(health.lastCatchUpError)}
          </div>
        ) : null}
        <div className="col-span-2 text-muted">
          Retention: {String(health.lastRetentionAt || "—")} · Recovery:{" "}
          {String(health.lastRecoveryAt || "—")}
        </div>
      </div>
    </section>
  );
}

export function OverviewStats({ overview }: { overview: AdminRow }) {
  return (
    <section className="glass grid grid-cols-2 gap-2 rounded-2xl p-4 text-sm">
      <div>
        Users <span className="text-cyan">{String(overview.users)}</span>
      </div>
      <div>
        Managed <span className="text-cyan">{String(overview.managedTeams)}</span>
      </div>
      <div>
        Available <span className="text-cyan">{String(overview.availableTeams)}</span>
      </div>
      <div>
        Live FX <span className="text-cyan">{String(overview.liveFixtures)}</span>
      </div>
      <div className="col-span-2 text-xs text-muted">
        Tourney #{String((overview.tournament as { number?: number })?.number ?? "—")} ·{" "}
        {String((overview.tournament as { round?: string })?.round ?? "—")} · retention{" "}
        {String(overview.retentionDays)}d ·{" "}
        {overview.progressionPaused ? "PAUSED" : "running"}
      </div>
    </section>
  );
}

export function ProgressionControls({ paused, run }: { paused: boolean; run: AdminRun }) {
  return (
    <div className="grid grid-cols-2 gap-2">
      <button
        type="button"
        className="btn-primary text-xs"
        onClick={() => run(() => footfiveApi.adminCatchUp(), "Catch-up run")}
      >
        Catch up
      </button>
      <button
        type="button"
        className="btn-ghost text-xs"
        onClick={() =>
          run(
            () =>
              paused
                ? footfiveApi.adminResume()
                : footfiveApi.adminPause(),
            paused ? "Resumed" : "Paused",
          )
        }
      >
        {paused ? "Resume" : "Pause"}
      </button>
    </div>
  );
}

function ActiveRound({ round }: { round: { label?: string; status?: string; scheduledAt?: string } }) {
  return (
    <p className="text-xs text-cyan" data-testid="admin-active-round">
      Round:{" "}
      {String(round.label || "")} ·{" "}
      {String(round.status || "")} ·
      kickoff{" "}
      {String(
        round.scheduledAt || "—",
      )}
    </p>
  );
}

export function BetweenRoundTiming({ overview, timing, run }: { overview: AdminRow; timing: AdminTiming; run: AdminRun }) {
  const { betweenMins, setBetweenMins } = timing;
  return (
    <section
      className="glass space-y-2 rounded-2xl p-4 text-sm"
      data-testid="admin-timing"
    >
      <p className="text-[11px] uppercase tracking-widest text-muted">
        Between-round timing
      </p>
      <p className="text-xs text-muted">
        Server: {String(overview.serverTime || "—")} · Next action:{" "}
        {String(overview.nextActionAt || "—")}
      </p>
      {overview.activeRound ? (
        <ActiveRound round={overview.activeRound as { label?: string; status?: string; scheduledAt?: string }} />
      ) : null}
      <label className="flex items-center gap-2 text-xs">
        <span className="text-muted">Break between rounds (minutes)</span>
        <input
          className="input !min-h-9 !w-24 !py-1 text-sm"
          type="number"
          min={1}
          max={1440}
          value={betweenMins}
          onChange={(e) => setBetweenMins(Number(e.target.value))}
          data-testid="between-round-minutes"
        />
      </label>
      <div className="grid grid-cols-2 gap-2">
        <button
          type="button"
          className="btn-primary text-xs"
          data-testid="save-between-round"
          onClick={() =>
            run(
              () =>
                footfiveApi.adminWorldSettings({
                  between_round_minutes: betweenMins,
                  reason: "admin_timing",
                }),
              `Saved ${betweenMins} min interval`,
            )
          }
        >
          Save interval
        </button>
        <button
          type="button"
          className="btn-ghost text-xs"
          data-testid="apply-between-round"
          onClick={() =>
            run(
              () => footfiveApi.adminApplyBetweenRound("admin_apply_waiting"),
              "Applied to waiting round",
            )
          }
        >
          Apply to waiting round
        </button>
      </div>
      <p className="text-[11px] text-muted">
        Apply only works when the next round has not started. Live rounds are never
        rescheduled.
      </p>
    </section>
  );
}

export function MatchSpeed({ timing, run }: { timing: AdminTiming; run: AdminRun }) {
  const { matchSec, setMatchSec } = timing;
  const full = matchSpanEstimate(90, matchSec);
  const extra = matchSpanEstimate(30, matchSec);
  return (
    <section
      className="glass space-y-2 rounded-2xl p-4 text-sm"
      data-testid="admin-match-speed"
    >
      <p className="text-[11px] uppercase tracking-widest text-muted">
        Real seconds per match minute
      </p>
      <label className="flex flex-wrap items-center gap-2 text-xs">
        <span className="text-muted">Seconds</span>
        <input
          className="input !min-h-9 !w-24 !py-1 text-sm"
          type="number"
          min={1}
          max={60}
          value={matchSec}
          onChange={(e) => setMatchSec(Number(e.target.value))}
          data-testid="match-minute-seconds"
        />
      </label>
      <p className="text-xs text-cyan" data-testid="match-speed-estimate">
        {matchSec}s per match minute · 90′ ≈ {full.minutes}m{" "}
        {full.seconds}s · ET (30′) ≈ {extra.minutes}m{" "}
        {extra.seconds}s
      </p>
      <p className="text-[11px] text-muted">
        Applies to matches that have not started. Live fixtures keep their kickoff
        speed snapshot.
      </p>
      <button
        type="button"
        className="btn-primary text-xs"
        data-testid="save-match-speed"
        onClick={() =>
          run(
            () =>
              footfiveApi.adminWorldSettings({
                match_minute_real_seconds: matchSec,
                reason: "admin_match_speed",
              }),
            `Saved ${matchSec}s per match minute (next unstarted matches)`,
          )
        }
      >
        Save match speed
      </button>
    </section>
  );
}

export function ChampionshipTiming({ timing, run }: { timing: AdminTiming; run: AdminRun }) {
  const { gapMins, setGapMins, windowMins, setWindowMins } = timing;
  return (
    <section className="glass space-y-2 rounded-2xl p-4 text-sm" data-testid="admin-championship-timing">
      <p className="text-[11px] uppercase tracking-widest text-muted">Championship cycle</p>
      <div className="flex flex-wrap gap-3 text-xs">
        <label className="flex items-center gap-2">
          <span className="text-muted">Next championship starts (min after final)</span>
          <input
            className="input !min-h-9 !w-24 !py-1 text-sm"
            type="number"
            min={1}
            max={1440}
            value={gapMins}
            onChange={(e) => setGapMins(Number(e.target.value))}
            data-testid="championship-gap-minutes"
          />
        </label>
        <label className="flex items-center gap-2">
          <span className="text-muted">Fixtures shown (min before kick-off)</span>
          <input
            className="input !min-h-9 !w-24 !py-1 text-sm"
            type="number"
            min={1}
            max={1440}
            value={windowMins}
            onChange={(e) => setWindowMins(Number(e.target.value))}
            data-testid="fixtures-window-minutes"
          />
        </label>
      </div>
      <p className="text-[11px] text-muted">The fixture window must fit inside the gap. Applies to the next championship that has not been drawn yet.</p>
      <button
        type="button"
        className="btn-primary text-xs"
        disabled={windowMins > gapMins}
        data-testid="save-championship-timing"
        onClick={() =>
          run(
            () =>
              footfiveApi.adminWorldSettings({
                championship_gap_minutes: gapMins,
                fixtures_window_minutes: windowMins,
                reason: "admin_championship_timing",
              }),
            `Saved: next championship ${gapMins} min after the final, fixtures ${windowMins} min before`,
          )
        }
      >
        Save championship timing
      </button>
    </section>
  );
}

export function DashboardPanel({
  overview,
  health,
  timing,
  run,
}: {
  overview: AdminRow;
  health: AdminRow | null;
  timing: AdminTiming;
  run: AdminRun;
}) {
  return (
    <div className="space-y-3">
      {health ? <HealthSection health={health} /> : null}
      <OverviewStats overview={overview} />
      <ProgressionControls paused={!!overview.progressionPaused} run={run} />
      <BetweenRoundTiming overview={overview} timing={timing} run={run} />
      <MatchSpeed timing={timing} run={run} />
      <ChampionshipTiming timing={timing} run={run} />
    </div>
  );
}
