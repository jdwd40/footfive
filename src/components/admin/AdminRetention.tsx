import { footfiveApi } from "../../lib/pocketbase";
import { RETENTION_PRESETS } from "./adminHelpers";
import type { AdminRow, AdminRun } from "./useAdminData";

export function RetentionPanel({ retention, run }: { retention: AdminRow; run: AdminRun }) {
  return (
    <div className="space-y-3">
      <section className="glass rounded-2xl p-4 text-sm">
        <p>
          Policy:{" "}
          {retention.never
            ? "Never delete"
            : `${String(retention.retention_days)} days`}
        </p>
        <p className="text-xs text-muted">
          Summaries {String(retention.match_summaries)} · purged{" "}
          {String(retention.events_purged)}
        </p>
        <p className="text-xs text-muted">
          Last run: {String(retention.last_retention_at || "never")}
        </p>
      </section>
      <div className="flex flex-wrap gap-2">
        {RETENTION_PRESETS.map((d) => (
          <button
            key={d}
            type="button"
            className="btn-ghost !min-h-9 text-xs"
            onClick={() =>
              run(
                () =>
                  footfiveApi.adminWorldSettings({
                    retention_days: d,
                    reason: "set retention",
                  }),
                `Retention ${d || "never"}`,
              )
            }
          >
            {d === 0 ? "Never" : `${d}d`}
          </button>
        ))}
      </div>
      <button
        type="button"
        className="btn-ghost w-full text-xs"
        onClick={() =>
          run(() => footfiveApi.adminRetentionPreview(), "Preview done (no delete)")
        }
      >
        Preview cleanup
      </button>
      <button
        type="button"
        className="btn-primary w-full text-xs"
        onClick={() => {
          if (confirm("Run retention cleanup now?")) {
            void run(() => footfiveApi.adminRetentionRun(), "Cleanup run");
          }
        }}
      >
        Run cleanup
      </button>
      <p className="text-xs text-muted">
        Backup: stop PocketBase, copy <code>pocketbase/pb_data/</code>, restart. Never commit
        pb_data. Restore by replacing pb_data from backup.
      </p>
    </div>
  );
}
