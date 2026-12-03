import { footfiveApi } from "../../lib/pocketbase";
import { stallSummary } from "./adminHelpers";
import type { AdminRow, AdminRun } from "./useAdminData";

/** Runs the action only after the admin confirms the prompt. */
function confirmThen(question: string, action: () => void) {
  if (confirm(question)) action();
}

export function BackfillSection({ backfill, run }: { backfill: AdminRow | null; run: AdminRun }) {
  return (
    <section className="glass space-y-2 rounded-2xl p-4 text-sm">
      <p className="text-[11px] uppercase tracking-widest text-muted">Backfill</p>
      {backfill ? (
        <p className="text-xs text-muted">
          Finalised states {String(backfill.finalised_match_states)} · summaries{" "}
          {String(backfill.match_summaries)} · missing ~{" "}
          {String(backfill.estimated_missing_summaries)}
        </p>
      ) : null}
      <button
        type="button"
        className="btn-ghost w-full text-xs"
        onClick={() =>
          run(() => footfiveApi.adminBackfillPreview(), "Backfill preview")
        }
      >
        Preview backfill
      </button>
      <button
        type="button"
        className="btn-primary w-full text-xs"
        onClick={() =>
          confirmThen("Run historical backfill? Idempotent; no fabrication.", () => {
            void run(() => footfiveApi.adminBackfillRun(), "Backfill run");
          })
        }
      >
        Run backfill
      </button>
    </section>
  );
}

export function RecoverySection({
  recovery,
  setRecovery,
  run,
}: {
  recovery: AdminRow | null;
  setRecovery: (status: AdminRow) => void;
  run: AdminRun;
}) {
  return (
    <section className="glass space-y-2 rounded-2xl p-4 text-sm">
      <p className="text-[11px] uppercase tracking-widest text-muted">Stall recovery</p>
      {recovery ? (
        <p className="text-xs text-muted">
          Stalls:{" "}
          {stallSummary(recovery)}
        </p>
      ) : null}
      <button
        type="button"
        className="btn-ghost w-full text-xs"
        onClick={() =>
          run(() => footfiveApi.adminRecoveryStatus().then(setRecovery), "Status refreshed")
        }
      >
        Refresh stall status
      </button>
      <button
        type="button"
        className="btn-ghost w-full text-xs"
        onClick={() =>
          confirmThen("Clear stale world processing lock?", () => {
            void run(() => footfiveApi.adminClearLock(), "Lock cleared");
          })
        }
      >
        Clear world lock
      </button>
      <button
        type="button"
        className="btn-primary w-full text-xs"
        onClick={() =>
          confirmThen("Run global recovery (catch-up + clear stale locks)?", () => {
            void run(() => footfiveApi.adminRecoveryRun(), "Recovery run");
          })
        }
      >
        Run recovery
      </button>
    </section>
  );
}

export function ToolsPanel({
  backfill,
  recovery,
  setRecovery,
  run,
}: {
  backfill: AdminRow | null;
  recovery: AdminRow | null;
  setRecovery: (status: AdminRow) => void;
  run: AdminRun;
}) {
  return (
    <div className="space-y-4">
      <BackfillSection backfill={backfill} run={run} />
      <RecoverySection recovery={recovery} setRecovery={setRecovery} run={run} />
    </div>
  );
}
