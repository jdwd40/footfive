import { useEffect, useRef, useState } from "react";
import { footfiveApi } from "../../lib/pocketbase";

export type AdminRow = Record<string, unknown>;
export type AdminRun = (fn: () => Promise<unknown>, ok: string) => Promise<void>;
type UserList = Awaited<ReturnType<typeof footfiveApi.adminUsers>>;

/** A speed or interval from the overview, or null when it is not a whole positive value. */
export function positiveSetting(value: unknown, fallback: number): number | null {
  const n = Number(value ?? fallback);
  return !Number.isNaN(n) && n >= 1 ? n : null;
}

/** Timing inputs from the overview; null break or speed means keep the current input. */
export function overviewTiming(o: AdminRow) {
  return {
    betweenMins: positiveSetting(o.betweenRoundMinutes, 1),
    matchSec: positiveSetting(o.matchMinuteRealSeconds, 6),
    gapMins: Number(o.championshipGapMinutes ?? 10),
    windowMins: Number(o.fixturesWindowMinutes ?? 5),
  };
}

/** True when a delete emptied a later page, so the list steps back one page. */
export function needsStepBack(listed: UserList, page: number): boolean {
  return (listed.users || []).length === 0 && page > 1;
}

/** The user rows and pager state for a listed page. */
export function userListView(listed: UserList, shownPage: number) {
  return {
    users: listed.users || [],
    page: typeof listed.page === "number" ? listed.page : shownPage,
    total: typeof listed.totalItems === "number" ? listed.totalItems : null,
    hasMore: !!listed.hasMore,
  };
}

/** The retry banner for failed secondary panels, or "" when all loaded. */
export function panelFailureMessage(results: PromiseSettledResult<unknown>[]): string {
  const failed = results.filter((r) => r.status === "rejected").length;
  return failed ? `${failed} admin panel(s) failed to load — retry` : "";
}

/** An error's message, or the fallback for a non-Error rejection. */
export function errorMessage(err: unknown, fallback: string): string {
  return err instanceof Error ? err.message : fallback;
}

function rowsOr(rows: AdminRow[] | undefined): AdminRow[] {
  return rows || [];
}

/** Calls apply with the value of a fulfilled panel request. */
function whenFulfilled<T>(result: PromiseSettledResult<T>, apply: (value: T) => void) {
  if (result.status === "fulfilled") apply(result.value);
}

/** The admin overview, panels, timing inputs and user list query, with load and action runners. */
export function useAdminData() {
  const [overview, setOverview] = useState<AdminRow | null>(null);
  const [users, setUsers] = useState<AdminRow[]>([]);
  const [teams, setTeams] = useState<AdminRow[]>([]);
  const [retention, setRetention] = useState<AdminRow | null>(null);
  const [audit, setAudit] = useState<AdminRow[]>([]);
  const [backfill, setBackfill] = useState<AdminRow | null>(null);
  const [recovery, setRecovery] = useState<AdminRow | null>(null);
  const [health, setHealth] = useState<AdminRow | null>(null);
  const [error, setError] = useState("");
  const [msg, setMsg] = useState("");
  const [betweenMins, setBetweenMins] = useState(1);
  const [matchSec, setMatchSec] = useState(6);
  const [gapMins, setGapMins] = useState(10);
  const [windowMins, setWindowMins] = useState(5);
  const [userDraft, setUserDraft] = useState("");
  const [userPage, setUserPage] = useState(1);
  const [userTotal, setUserTotal] = useState<number | null>(null);
  const [userHasMore, setUserHasMore] = useState(false);
  // Applied list query. Actions and Retry reload this page; a new search sets page 1.
  const listRef = useRef({ q: "", page: 1 });
  const loadGen = useRef(0);

  function applyOverview(o: AdminRow) {
    setOverview(o);
    const t = overviewTiming(o);
    if (t.betweenMins !== null) setBetweenMins(t.betweenMins);
    if (t.matchSec !== null) setMatchSec(t.matchSec);
    setGapMins(t.gapMins);
    setWindowMins(t.windowMins);
  }

  /** Shows the listed users; false when a newer load overtook the step-back request. */
  async function applyUsers(result: PromiseSettledResult<UserList>, q: string, page: number, gen: number) {
    if (result.status !== "fulfilled") return true;
    let listed = result.value;
    let shownPage = page;
    // One step back when a delete empties the page. Do not walk to an unfiltered page 1.
    if (needsStepBack(listed, page)) {
      shownPage = page - 1;
      listRef.current = { q, page: shownPage };
      listed = await footfiveApi.adminUsers(q, shownPage, 200);
      if (gen !== loadGen.current) return false;
    }
    const view = userListView(listed, shownPage);
    setUsers(view.users);
    setUserPage(view.page);
    setUserTotal(view.total);
    setUserHasMore(view.hasMore);
    return true;
  }

  async function loadPanels(q: string, page: number, gen: number) {
    const results = await Promise.allSettled([
      footfiveApi.adminUsers(q, page, 200),
      footfiveApi.recordsTeams(),
      footfiveApi.adminRetention(),
      footfiveApi.adminAudit(),
      footfiveApi.adminBackfillStatus(),
      footfiveApi.adminRecoveryStatus(),
      footfiveApi.adminHealth(),
    ]);
    if (gen !== loadGen.current) return;
    if (!(await applyUsers(results[0], q, page, gen))) return;
    whenFulfilled(results[1], (v) => setTeams(rowsOr(v.teams)));
    whenFulfilled(results[2], setRetention);
    whenFulfilled(results[3], (v) => setAudit(rowsOr(v.entries)));
    whenFulfilled(results[4], setBackfill);
    whenFulfilled(results[5], setRecovery);
    whenFulfilled(results[6], setHealth);
    setError(panelFailureMessage(results));
  }

  async function load() {
    const gen = ++loadGen.current;
    const { q, page } = listRef.current;
    try {
      // Load overview first so shell is never blank if a secondary call fails
      const o = await footfiveApi.adminOverview();
      if (gen !== loadGen.current) return;
      applyOverview(o);
      await loadPanels(q, page, gen);
    } catch (err) {
      if (gen !== loadGen.current) return;
      setError(errorMessage(err, "Admin API unavailable"));
      // Keep shell visible — overview null still shows header/tabs
    }
  }

  useEffect(() => {
    void load();
  }, []);

  const run: AdminRun = async (fn, ok) => {
    setMsg("");
    setError("");
    try {
      await fn();
      setMsg(ok);
      await load();
    } catch (err) {
      setError(errorMessage(err, "Failed"));
    }
  };

  function showUserPage(q: string, page: number) {
    listRef.current = { q, page };
    setUserPage(page);
    void load();
  }

  return {
    overview,
    users,
    teams,
    retention,
    audit,
    backfill,
    recovery,
    setRecovery,
    health,
    error,
    msg,
    timing: {
      betweenMins,
      setBetweenMins,
      matchSec,
      setMatchSec,
      gapMins,
      setGapMins,
      windowMins,
      setWindowMins,
    },
    userList: {
      draft: userDraft,
      setDraft: setUserDraft,
      page: userPage,
      total: userTotal,
      hasMore: userHasMore,
      search: () => showUserPage(userDraft.trim(), 1),
      previous: () => showUserPage(listRef.current.q, Math.max(1, listRef.current.page - 1)),
      next: () => showUserPage(listRef.current.q, listRef.current.page + 1),
    },
    load,
    run,
  };
}

export type AdminTiming = ReturnType<typeof useAdminData>["timing"];
export type AdminUserList = ReturnType<typeof useAdminData>["userList"];
