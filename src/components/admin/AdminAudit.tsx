import type { AdminRow } from "./useAdminData";

export function AuditPanel({ audit }: { audit: AdminRow[] }) {
  return (
    <ul className="space-y-2 text-xs">
      {audit.map((a) => (
        <li key={String(a.id)} className="glass rounded-xl p-2">
          <span className="text-cyan">{String(a.action)}</span>{" "}
          <span className="text-muted">
            {String(a.target_type)} {String(a.target_id)}
          </span>
          <div className="text-muted">{String(a.created)}</div>
        </li>
      ))}
    </ul>
  );
}
