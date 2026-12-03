import { footfiveApi } from "../../lib/pocketbase";
import type { AdminRow, AdminRun } from "./useAdminData";

export function TeamCard({ t, run }: { t: AdminRow; run: AdminRun }) {
  return (
    <div className="glass rounded-2xl p-3 text-sm">
      <p className="font-semibold">{String(t.name)}</p>
      <p className="text-xs text-muted">
        {t.managerName ? String(t.managerName) : "AI"} · treasury{" "}
        {String(t.treasury)}
      </p>
      <div className="mt-2 flex flex-wrap gap-1">
        <button
          type="button"
          className="rounded-lg bg-white/10 px-2 py-1 text-[10px]"
          onClick={() =>
            run(
              () =>
                footfiveApi.adminTreasury(
                  String(t.id),
                  "add",
                  500,
                  "admin top-up",
                ),
              "Treasury +500",
            )
          }
        >
          +500 treasury
        </button>
        <button
          type="button"
          className="rounded-lg bg-white/10 px-2 py-1 text-[10px]"
          onClick={() =>
            run(
              () => footfiveApi.adminReleaseTeam(String(t.id), "admin release"),
              "Released",
            )
          }
        >
          Release manager
        </button>
        <button
          type="button"
          className="rounded-lg bg-white/10 px-2 py-1 text-[10px]"
          onClick={() =>
            run(
              () =>
                footfiveApi.adminResetTeam(String(t.id), "energy", "admin energy"),
              "Energy reset",
            )
          }
        >
          Reset energy
        </button>
      </div>
    </div>
  );
}

export function TeamsPanel({ teams, run }: { teams: AdminRow[]; run: AdminRun }) {
  return (
    <div className="space-y-2">
      {teams.map((t) => (
        <TeamCard key={String(t.id)} t={t} run={run} />
      ))}
    </div>
  );
}
