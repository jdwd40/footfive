import { useState } from "react";
import { Link } from "react-router-dom";
import Layout from "../components/Layout";
import { AuditPanel } from "../components/admin/AdminAudit";
import { DashboardPanel } from "../components/admin/AdminDashboard";
import { RetentionPanel } from "../components/admin/AdminRetention";
import { TeamsPanel } from "../components/admin/AdminTeams";
import { ToolsPanel } from "../components/admin/AdminTools";
import { UsersPanel } from "../components/admin/AdminUsers";
import { useAdminData } from "../components/admin/useAdminData";

type AdminTab = "dash" | "users" | "teams" | "retention" | "tools" | "audit";

const TABS = [
  ["dash", "Dashboard"],
  ["users", "Users"],
  ["teams", "Teams"],
  ["retention", "Retention"],
  ["tools", "Tools"],
  ["audit", "Audit"],
] as const;

function AdminTabs({ tab, setTab }: { tab: AdminTab; setTab: (tab: AdminTab) => void }) {
  return (
    <div className="mb-3 flex gap-1 overflow-x-auto">
      {TABS.map(([id, label]) => (
        <button
          key={id}
          type="button"
          onClick={() => setTab(id)}
          className={`shrink-0 rounded-xl px-3 py-2 text-xs font-semibold ${
            tab === id ? "bg-cyan/20 text-cyan" : "bg-white/5 text-muted"
          }`}
        >
          {label}
        </button>
      ))}
    </div>
  );
}

export default function AdminPage() {
  const admin = useAdminData();
  const { overview, error, msg, load, run } = admin;
  const [tab, setTab] = useState<AdminTab>("dash");

  return (
    <Layout title="Admin">
      <div className="mb-3 flex items-center justify-between gap-2" data-testid="admin-shell">
        <h1 className="font-display text-xl text-cyan">Administration</h1>
        <div className="flex gap-1">
          <button
            type="button"
            className="btn-ghost !min-h-9 !px-3 !py-1.5 text-xs"
            onClick={() => void load()}
            data-testid="admin-retry"
          >
            Retry
          </button>
          <Link to="/live" className="btn-ghost !min-h-9 !px-3 !py-1.5 text-xs">
            Exit
          </Link>
        </div>
      </div>

      {!overview && error ? (
        <div className="glass mb-3 rounded-2xl p-4 text-sm" data-testid="admin-api-error">
          <p className="text-magenta">{error}</p>
          <button type="button" className="btn-primary mt-3 text-xs" onClick={() => void load()}>
            Retry admin API
          </button>
        </div>
      ) : null}

      <AdminTabs tab={tab} setTab={setTab} />

      {error ? <p className="mb-2 text-sm text-magenta">{error}</p> : null}
      {msg ? <p className="mb-2 text-sm text-lime">{msg}</p> : null}

      {tab === "dash" && overview ? (
        <DashboardPanel overview={overview} health={admin.health} timing={admin.timing} run={run} />
      ) : null}
      {tab === "users" ? <UsersPanel users={admin.users} list={admin.userList} run={run} /> : null}
      {tab === "teams" ? <TeamsPanel teams={admin.teams} run={run} /> : null}
      {tab === "retention" && admin.retention ? (
        <RetentionPanel retention={admin.retention} run={run} />
      ) : null}
      {tab === "tools" ? (
        <ToolsPanel
          backfill={admin.backfill}
          recovery={admin.recovery}
          setRecovery={admin.setRecovery}
          run={run}
        />
      ) : null}
      {tab === "audit" ? <AuditPanel audit={admin.audit} /> : null}
    </Layout>
  );
}
