import type { FormEvent } from "react";
import { footfiveApi } from "../../lib/pocketbase";
import { createUserBody } from "./adminHelpers";
import type { AdminRow, AdminRun, AdminUserList } from "./useAdminData";

export function UserSearch({ list }: { list: AdminUserList }) {
  return (
    <form
      className="glass flex flex-wrap items-end gap-2 rounded-2xl p-3 text-sm"
      onSubmit={(ev) => {
        ev.preventDefault();
        list.search();
      }}
    >
      <label className="min-w-0 flex-1">
        <span className="text-muted">Search users</span>
        <input
          value={list.draft}
          onChange={(e) => list.setDraft(e.target.value)}
          className="mt-1 w-full rounded-lg border border-white/10 bg-black/30 px-2 py-2 text-sm"
          data-testid="admin-user-search"
        />
      </label>
      <button type="submit" className="btn-primary text-xs" data-testid="admin-user-search-submit">
        Search
      </button>
    </form>
  );
}

export function UserPager({ list }: { list: AdminUserList }) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
      <p className="text-muted" data-testid="admin-user-total">
        {list.total == null ? "…" : `${list.total} matching`}
      </p>
      <div className="flex gap-1">
        <button
          type="button"
          className="btn-ghost !min-h-9 !px-3 !py-1.5 text-xs"
          disabled={list.page <= 1}
          data-testid="admin-user-prev"
          onClick={list.previous}
        >
          Previous
        </button>
        <button
          type="button"
          className="btn-ghost !min-h-9 !px-3 !py-1.5 text-xs"
          disabled={!list.hasMore}
          data-testid="admin-user-next"
          onClick={list.next}
        >
          Next
        </button>
      </div>
    </div>
  );
}

export function CreateUserForm({ run }: { run: AdminRun }) {
  function submit(ev: FormEvent<HTMLFormElement>) {
    ev.preventDefault();
    const fd = new FormData(ev.currentTarget);
    void run(() => footfiveApi.adminCreateUser(createUserBody(fd)), "User created");
    ev.currentTarget.reset();
  }
  return (
    <form className="glass space-y-2 rounded-2xl p-3 text-sm" onSubmit={submit}>
      <p className="text-[11px] uppercase tracking-widest text-muted">Create user</p>
      <input
        name="email"
        type="email"
        required
        placeholder="email"
        className="w-full rounded-lg border border-white/10 bg-black/30 px-2 py-2 text-sm"
      />
      <input
        name="display_name"
        placeholder="display name"
        className="w-full rounded-lg border border-white/10 bg-black/30 px-2 py-2 text-sm"
      />
      <input
        name="password"
        type="password"
        required
        minLength={8}
        placeholder="initial password"
        className="w-full rounded-lg border border-white/10 bg-black/30 px-2 py-2 text-sm"
      />
      <button type="submit" className="btn-primary w-full text-xs">
        Create
      </button>
    </form>
  );
}

/** Asks for a temporary password and confirmation, then resets it. */
function resetPassword(u: AdminRow, run: AdminRun) {
  const pw = prompt("New temporary password (min 8 chars)");
  if (!pw || pw.length < 8) return;
  if (!confirm(`Reset password for ${String(u.email)}?`)) return;
  void run(
    () =>
      footfiveApi.adminResetPassword(
        String(u.id),
        pw,
        true,
        "admin password reset",
      ),
    "Password reset (not shown)",
  );
}

function UserActions({ u, run }: { u: AdminRow; run: AdminRun }) {
  return (
    <div className="mt-2 flex flex-wrap gap-1">
      <button
        type="button"
        className="rounded-lg bg-white/10 px-2 py-1 text-[10px]"
        onClick={() =>
          run(
            () =>
              footfiveApi.adminCredits(
                String(u.id),
                "add",
                100,
                "admin bonus",
              ),
            "Credits +100",
          )
        }
      >
        +100 credits
      </button>
      <button
        type="button"
        className="rounded-lg bg-white/10 px-2 py-1 text-[10px]"
        onClick={() =>
          run(
            () =>
              u.disabled
                ? footfiveApi.adminEnableUser(String(u.id), "enable")
                : footfiveApi.adminDisableUser(String(u.id), "disable"),
            u.disabled ? "Enabled" : "Disabled",
          )
        }
      >
        {u.disabled ? "Enable" : "Disable"}
      </button>
      <button
        type="button"
        className="rounded-lg bg-magenta/20 px-2 py-1 text-[10px] text-magenta"
        onClick={() => {
          if (confirm(`Delete ${String(u.email)}?`)) {
            void run(
              () => footfiveApi.adminDeleteUser(String(u.id), "admin delete"),
              "Deleted",
            );
          }
        }}
      >
        Delete
      </button>
      <button
        type="button"
        className="rounded-lg bg-white/10 px-2 py-1 text-[10px]"
        onClick={() => resetPassword(u, run)}
      >
        Reset password
      </button>
    </div>
  );
}

export function UserCard({ u, run }: { u: AdminRow; run: AdminRun }) {
  return (
    <div className="glass rounded-2xl p-3 text-sm">
      <div className="flex justify-between gap-2">
        <div>
          <p className="font-semibold">{String(u.display_name || u.email)}</p>
          <p className="text-xs text-muted">
            {String(u.email)} · {String(u.role)} · credits {String(u.credits)}
            {u.disabled ? " · DISABLED" : ""}
          </p>
          <p className="text-xs text-muted">
            Team:{" "}
            {(u.team as { name?: string } | null)?.name || "none"}
          </p>
        </div>
      </div>
      <UserActions u={u} run={run} />
    </div>
  );
}

export function UsersPanel({ users, list, run }: { users: AdminRow[]; list: AdminUserList; run: AdminRun }) {
  return (
    <div className="space-y-2">
      <UserSearch list={list} />
      <UserPager list={list} />
      <CreateUserForm run={run} />
      {users.map((u) => (
        <UserCard key={String(u.id)} u={u} run={run} />
      ))}
    </div>
  );
}
