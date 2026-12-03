import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { footfiveApi } from "../../lib/pocketbase";
import AdminPage from "../../pages/AdminPage";
import { AuditPanel } from "./AdminAudit";
import { createUserBody, healthStatusClass, matchSpanEstimate, stallSummary } from "./adminHelpers";
import { DashboardPanel } from "./AdminDashboard";
import { RetentionPanel } from "./AdminRetention";
import { TeamsPanel } from "./AdminTeams";
import { ToolsPanel } from "./AdminTools";
import { UsersPanel } from "./AdminUsers";
import {
  errorMessage,
  needsStepBack,
  overviewTiming,
  panelFailureMessage,
  positiveSetting,
  userListView,
  type AdminRun,
  type AdminTiming,
  type AdminUserList,
} from "./useAdminData";

vi.mock("../Layout", () => ({ default: ({ children }: { children: React.ReactNode }) => <div>{children}</div> }));
vi.mock("../../lib/pocketbase", () => {
  const names = [
    "adminOverview", "adminUsers", "recordsTeams", "adminRetention", "adminAudit", "adminBackfillStatus",
    "adminRecoveryStatus", "adminHealth", "adminCatchUp", "adminPause", "adminResume", "adminWorldSettings",
    "adminApplyBetweenRound", "adminCreateUser", "adminCredits", "adminEnableUser", "adminDisableUser",
    "adminDeleteUser", "adminResetPassword", "adminTreasury", "adminReleaseTeam", "adminResetTeam",
    "adminRetentionPreview", "adminRetentionRun", "adminBackfillPreview", "adminBackfillRun", "adminClearLock",
    "adminRecoveryRun",
  ];
  return { footfiveApi: Object.fromEntries(names.map((n) => [n, vi.fn(async () => ({ ok: true }))])) };
});

const api = vi.mocked(footfiveApi);

/** Runs the action at once, as the page's runner does, and records the success message. */
function runner() {
  const run = vi.fn<AdminRun>(async (fn) => {
    await fn();
  });
  return run;
}

function timing(overrides: Partial<AdminTiming> = {}): AdminTiming {
  return {
    betweenMins: 2,
    setBetweenMins: vi.fn(),
    matchSec: 7,
    setMatchSec: vi.fn(),
    gapMins: 10,
    setGapMins: vi.fn(),
    windowMins: 5,
    setWindowMins: vi.fn(),
    ...overrides,
  };
}

function userList(overrides: Partial<AdminUserList> = {}): AdminUserList {
  return {
    draft: "",
    setDraft: vi.fn(),
    page: 1,
    total: null,
    hasMore: false,
    search: vi.fn(),
    previous: vi.fn(),
    next: vi.fn(),
    ...overrides,
  };
}

let confirmSpy: ReturnType<typeof vi.spyOn>;
let promptSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(true);
  promptSpy = vi.spyOn(window, "prompt").mockReturnValue("longenough");
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  confirmSpy.mockRestore();
  promptSpy.mockRestore();
});

describe("admin pure helpers", () => {
  it("accepts only positive overview speeds, with the default for a missing value", () => {
    expect(positiveSetting(undefined, 6)).toBe(6);
    expect(positiveSetting("8", 6)).toBe(8);
    expect(positiveSetting(0, 6)).toBeNull();
    expect(positiveSetting("x", 6)).toBeNull();
    expect(overviewTiming({ championshipGapMinutes: "12" })).toEqual({ betweenMins: 1, matchSec: 6, gapMins: 12, windowMins: 5 });
  });

  it("steps back only from an emptied later page", () => {
    const empty = { users: [], page: 2, perPage: 200, totalItems: 0, hasMore: false };
    expect(needsStepBack(empty, 2)).toBe(true);
    expect(needsStepBack(empty, 1)).toBe(false);
    expect(needsStepBack({ ...empty, users: [{ id: "a" }] }, 2)).toBe(false);
  });

  it("falls back to the requested page and an unknown total", () => {
    const bare = { users: undefined, hasMore: 1 } as unknown as Parameters<typeof userListView>[0];
    expect(userListView(bare, 3)).toEqual({ users: [], page: 3, total: null, hasMore: true });
  });

  it("formats panel failures and errors", () => {
    expect(panelFailureMessage([{ status: "fulfilled", value: 1 }])).toBe("");
    expect(panelFailureMessage([{ status: "rejected", reason: 1 }, { status: "rejected", reason: 2 }])).toBe(
      "2 admin panel(s) failed to load — retry",
    );
    expect(errorMessage(new Error("boom"), "Failed")).toBe("boom");
    expect(errorMessage("nope", "Failed")).toBe("Failed");
  });

  it("colours health, estimates match spans, summarises stalls and builds the create body", () => {
    expect([healthStatusClass("healthy"), healthStatusClass("failed"), healthStatusClass("degraded")]).toEqual([
      "text-lime", "text-magenta", "text-amber",
    ]);
    expect(matchSpanEstimate(90, 7)).toEqual({ minutes: 11, seconds: 30 });
    expect(stallSummary({ hasStalls: false })).toBe("none detected");
    expect(stallSummary({ hasStalls: true, stalledMatches: [1, 2] })).toBe("2 matches, 0 rounds");
    const fd = new FormData();
    fd.set("email", "a@t.local");
    expect(createUserBody(fd)).toEqual({ email: "a@t.local", password: "", display_name: "", reason: "admin create" });
  });
});

describe("admin dashboard panel", () => {
  const overview = {
    users: 4, managedTeams: 2, availableTeams: 14, liveFixtures: 1, retentionDays: 30,
    tournament: { number: 7, round: "qf" }, serverTime: "now", nextActionAt: "soon",
    activeRound: { label: "Quarter-finals", status: "waiting", scheduledAt: "later" },
  };

  it("shows health, stats and the active round", () => {
    render(
      <DashboardPanel
        overview={overview}
        health={{ status: "failed", liveFixtures: 1, stalledFixtures: 0, lastCatchUpDurationMs: 12, lastCatchUpError: "lock" }}
        timing={timing()}
        run={runner()}
      />,
    );
    expect(screen.getByTestId("health-status")).toHaveClass("text-magenta");
    expect(screen.getByTestId("admin-health")).toHaveTextContent("Last catch-up: — (12ms)");
    expect(screen.getByText("lock")).toBeTruthy();
    expect(screen.getByText(/Tourney #7 · qf · retention 30d · running/)).toBeTruthy();
    expect(screen.getByTestId("admin-active-round")).toHaveTextContent("Round: Quarter-finals · waiting · kickoff later");
    expect(screen.getByTestId("match-speed-estimate")).toHaveTextContent("7s per match minute · 90′ ≈ 11m 30s · ET (30′) ≈ 4m 30s");
  });

  it("omits health when it has not loaded and resumes a paused world", async () => {
    const run = runner();
    render(<DashboardPanel overview={{ ...overview, progressionPaused: true, activeRound: null }} health={null} timing={timing()} run={run} />);
    expect(screen.queryByTestId("admin-health")).toBeNull();
    expect(screen.queryByTestId("admin-active-round")).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Resume" }));
    expect(api.adminResume).toHaveBeenCalled();
    expect(run).toHaveBeenLastCalledWith(expect.any(Function), "Resumed");
    await userEvent.click(screen.getByRole("button", { name: "Catch up" }));
    expect(api.adminCatchUp).toHaveBeenCalled();
  });

  it("pauses a running world and saves every timing setting", async () => {
    const run = runner();
    const t = timing();
    render(<DashboardPanel overview={overview} health={null} timing={t} run={run} />);
    await userEvent.click(screen.getByRole("button", { name: "Pause" }));
    expect(api.adminPause).toHaveBeenCalled();
    await userEvent.click(screen.getByTestId("save-between-round"));
    expect(api.adminWorldSettings).toHaveBeenCalledWith({ between_round_minutes: 2, reason: "admin_timing" });
    expect(run).toHaveBeenLastCalledWith(expect.any(Function), "Saved 2 min interval");
    await userEvent.click(screen.getByTestId("apply-between-round"));
    expect(api.adminApplyBetweenRound).toHaveBeenCalledWith("admin_apply_waiting");
    await userEvent.click(screen.getByTestId("save-match-speed"));
    expect(api.adminWorldSettings).toHaveBeenCalledWith({ match_minute_real_seconds: 7, reason: "admin_match_speed" });
    await userEvent.click(screen.getByTestId("save-championship-timing"));
    expect(api.adminWorldSettings).toHaveBeenCalledWith({
      championship_gap_minutes: 10, fixtures_window_minutes: 5, reason: "admin_championship_timing",
    });
    fireEvent.change(screen.getByTestId("between-round-minutes"), { target: { value: "3" } });
    fireEvent.change(screen.getByTestId("match-minute-seconds"), { target: { value: "9" } });
    fireEvent.change(screen.getByTestId("championship-gap-minutes"), { target: { value: "20" } });
    fireEvent.change(screen.getByTestId("fixtures-window-minutes"), { target: { value: "4" } });
    expect([t.setBetweenMins, t.setMatchSec, t.setGapMins, t.setWindowMins].map((f) => vi.mocked(f).mock.calls[0][0])).toEqual([3, 9, 20, 4]);
  });

  it("disables championship timing when the window exceeds the gap", () => {
    render(<DashboardPanel overview={overview} health={null} timing={timing({ windowMins: 11 })} run={runner()} />);
    expect(screen.getByTestId("save-championship-timing")).toBeDisabled();
  });
});

describe("admin users panel", () => {
  const ada = { id: "u1", email: "ada@t.local", role: "user", credits: 5, disabled: true, team: null };

  it("searches, pages and edits the draft through the list controls", async () => {
    const list = userList({ total: 3, page: 2, hasMore: true });
    render(<UsersPanel users={[]} list={list} run={runner()} />);
    expect(screen.getByTestId("admin-user-total")).toHaveTextContent("3 matching");
    await userEvent.click(screen.getByTestId("admin-user-prev"));
    await userEvent.click(screen.getByTestId("admin-user-next"));
    await userEvent.click(screen.getByTestId("admin-user-search-submit"));
    fireEvent.change(screen.getByTestId("admin-user-search"), { target: { value: "q" } });
    expect([list.previous, list.next, list.search].map((f) => vi.mocked(f).mock.calls.length)).toEqual([1, 1, 1]);
    expect(list.setDraft).toHaveBeenCalledWith("q");
  });

  it("creates a user from the form and clears it", async () => {
    const run = runner();
    render(<UsersPanel users={[]} list={userList()} run={run} />);
    await userEvent.type(screen.getByPlaceholderText("email"), "new@t.local");
    await userEvent.type(screen.getByPlaceholderText("display name"), "New");
    await userEvent.type(screen.getByPlaceholderText("initial password"), "password1");
    await userEvent.click(screen.getByRole("button", { name: "Create" }));
    expect(api.adminCreateUser).toHaveBeenCalledWith({
      email: "new@t.local", password: "password1", display_name: "New", reason: "admin create",
    });
    expect(run).toHaveBeenLastCalledWith(expect.any(Function), "User created");
    expect(screen.getByPlaceholderText("email")).toHaveValue("");
  });

  it("shows a disabled user without a team and runs each account action", async () => {
    const run = runner();
    render(<UsersPanel users={[ada]} list={userList()} run={run} />);
    expect(screen.getByText("ada@t.local")).toBeTruthy();
    expect(screen.getByText(/· DISABLED/)).toBeTruthy();
    expect(screen.getByText("Team: none")).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "+100 credits" }));
    expect(api.adminCredits).toHaveBeenCalledWith("u1", "add", 100, "admin bonus");
    await userEvent.click(screen.getByRole("button", { name: "Enable" }));
    expect(api.adminEnableUser).toHaveBeenCalledWith("u1", "enable");
    expect(run).toHaveBeenLastCalledWith(expect.any(Function), "Enabled");
    await userEvent.click(screen.getByRole("button", { name: "Reset password" }));
    expect(api.adminResetPassword).toHaveBeenCalledWith("u1", "longenough", true, "admin password reset");
    await userEvent.click(screen.getByRole("button", { name: "Delete" }));
    expect(api.adminDeleteUser).toHaveBeenCalledWith("u1", "admin delete");
  });

  it("does nothing when a delete or password reset is declined or the password is short", async () => {
    const run = runner();
    render(<UsersPanel users={[ada]} list={userList()} run={run} />);
    promptSpy.mockReturnValueOnce("short");
    await userEvent.click(screen.getByRole("button", { name: "Reset password" }));
    promptSpy.mockReturnValueOnce(null);
    await userEvent.click(screen.getByRole("button", { name: "Reset password" }));
    expect(confirmSpy).not.toHaveBeenCalled();
    confirmSpy.mockReturnValue(false);
    await userEvent.click(screen.getByRole("button", { name: "Reset password" }));
    await userEvent.click(screen.getByRole("button", { name: "Delete" }));
    expect(run).not.toHaveBeenCalled();
  });
});

describe("admin teams panel", () => {
  it("labels AI teams and runs each team action", async () => {
    const run = runner();
    render(<TeamsPanel teams={[{ id: "t1", name: "Neon", treasury: 40 }, { id: "t2", name: "Volt", managerName: "Ada", treasury: 0 }]} run={run} />);
    expect(screen.getByText("AI · treasury 40")).toBeTruthy();
    expect(screen.getByText("Ada · treasury 0")).toBeTruthy();
    const [first] = screen.getAllByRole("button", { name: "+500 treasury" });
    await userEvent.click(first);
    expect(api.adminTreasury).toHaveBeenCalledWith("t1", "add", 500, "admin top-up");
    await userEvent.click(screen.getAllByRole("button", { name: "Release manager" })[1]);
    expect(api.adminReleaseTeam).toHaveBeenCalledWith("t2", "admin release");
    await userEvent.click(screen.getAllByRole("button", { name: "Reset energy" })[0]);
    expect(api.adminResetTeam).toHaveBeenCalledWith("t1", "energy", "admin energy");
    expect(run).toHaveBeenLastCalledWith(expect.any(Function), "Energy reset");
  });
});

describe("admin retention panel", () => {
  it("shows the policy and sets each preset", async () => {
    const run = runner();
    render(<RetentionPanel retention={{ retention_days: 30, match_summaries: 12, events_purged: 3 }} run={run} />);
    expect(screen.getByText("Policy: 30 days")).toBeTruthy();
    expect(screen.getByText("Last run: never")).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Never" }));
    expect(api.adminWorldSettings).toHaveBeenCalledWith({ retention_days: 0, reason: "set retention" });
    expect(run).toHaveBeenLastCalledWith(expect.any(Function), "Retention never");
    await userEvent.click(screen.getByRole("button", { name: "90d" }));
    expect(run).toHaveBeenLastCalledWith(expect.any(Function), "Retention 90");
  });

  it("previews freely and runs cleanup only once confirmed", async () => {
    const run = runner();
    render(<RetentionPanel retention={{ never: true, last_retention_at: "yesterday" }} run={run} />);
    expect(screen.getByText("Policy: Never delete")).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Preview cleanup" }));
    expect(api.adminRetentionPreview).toHaveBeenCalled();
    confirmSpy.mockReturnValueOnce(false);
    await userEvent.click(screen.getByRole("button", { name: "Run cleanup" }));
    expect(api.adminRetentionRun).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "Run cleanup" }));
    expect(api.adminRetentionRun).toHaveBeenCalledTimes(1);
  });
});

describe("admin tools panel", () => {
  it("shows backfill and stall status and runs confirmed tools", async () => {
    const run = runner();
    const setRecovery = vi.fn();
    api.adminRecoveryStatus.mockResolvedValueOnce({ hasStalls: false });
    render(
      <ToolsPanel
        backfill={{ finalised_match_states: 9, match_summaries: 7, estimated_missing_summaries: 2 }}
        recovery={{ hasStalls: true, stalledMatches: [1], stalledRounds: [1, 2] }}
        setRecovery={setRecovery}
        run={run}
      />,
    );
    expect(screen.getByText(/Finalised states 9 · summaries 7 · missing ~ 2/)).toBeTruthy();
    expect(screen.getByText("Stalls: 1 matches, 2 rounds")).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Preview backfill" }));
    expect(api.adminBackfillPreview).toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "Refresh stall status" }));
    expect(setRecovery).toHaveBeenCalledWith({ hasStalls: false });
    for (const name of ["Run backfill", "Clear world lock", "Run recovery"]) {
      await userEvent.click(screen.getByRole("button", { name }));
    }
    expect([api.adminBackfillRun, api.adminClearLock, api.adminRecoveryRun].map((f) => f.mock.calls.length)).toEqual([1, 1, 1]);
  });

  it("hides missing status and skips declined tools", async () => {
    confirmSpy.mockReturnValue(false);
    render(<ToolsPanel backfill={null} recovery={null} setRecovery={vi.fn()} run={runner()} />);
    expect(screen.queryByText(/Finalised states/)).toBeNull();
    expect(screen.queryByText(/Stalls:/)).toBeNull();
    for (const name of ["Run backfill", "Clear world lock", "Run recovery"]) {
      await userEvent.click(screen.getByRole("button", { name }));
    }
    expect([api.adminBackfillRun, api.adminClearLock, api.adminRecoveryRun].map((f) => f.mock.calls.length)).toEqual([0, 0, 0]);
  });
});

describe("admin audit panel", () => {
  it("lists each entry's action, target and time", () => {
    render(<AuditPanel audit={[{ id: "a1", action: "credits", target_type: "user", target_id: "u1", created: "today" }]} />);
    expect(screen.getByText("credits")).toBeTruthy();
    expect(screen.getByText("user u1")).toBeTruthy();
    expect(screen.getByText("today")).toBeTruthy();
  });
});

describe("admin page loading and actions", () => {
  function renderPage() {
    render(<MemoryRouter><AdminPage /></MemoryRouter>);
  }

  beforeEach(() => {
    api.adminOverview.mockResolvedValue({ users: 1 });
    api.adminUsers.mockResolvedValue({ users: [], page: 1, perPage: 200, totalItems: 0, hasMore: false });
    api.recordsTeams.mockResolvedValue({ teams: [{ id: "t1", name: "Neon", treasury: 1 }] });
    api.adminRetention.mockResolvedValue({ retention_days: 7 });
    api.adminAudit.mockResolvedValue({ entries: [{ id: "a1", action: "pause", target_type: "world", target_id: "w", created: "c" }] });
    api.adminBackfillStatus.mockResolvedValue({ finalised_match_states: 1 });
    api.adminRecoveryStatus.mockResolvedValue({ hasStalls: false });
    api.adminHealth.mockResolvedValue({ status: "healthy" });
  });

  it("keeps the shell with a retry when the overview fails", async () => {
    api.adminOverview.mockRejectedValueOnce(new Error("Admin only"));
    renderPage();
    expect(await screen.findByTestId("admin-api-error")).toHaveTextContent("Admin only");
    await userEvent.click(screen.getByRole("button", { name: "Retry admin API" }));
    await waitFor(() => expect(screen.queryByTestId("admin-api-error")).toBeNull());
    expect(screen.getByTestId("health-status")).toHaveTextContent("healthy");
  });

  it("reports failed secondary panels and loads the others into their tabs", async () => {
    api.adminHealth.mockRejectedValueOnce(new Error("down"));
    api.adminAudit.mockRejectedValueOnce("down");
    renderPage();
    expect(await screen.findByText("2 admin panel(s) failed to load — retry")).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Teams" }));
    expect(screen.getByText("AI · treasury 1")).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Retention" }));
    expect(screen.getByText("Policy: 7 days")).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Tools" }));
    expect(screen.getByText("Stalls: none detected")).toBeTruthy();
    await userEvent.click(screen.getByTestId("admin-retry"));
    await waitFor(() => expect(screen.queryByText(/failed to load/)).toBeNull());
    await userEvent.click(screen.getByRole("button", { name: "Audit" }));
    expect(screen.getByText("pause")).toBeTruthy();
  });

  it("shows the action message and reloads, or the action error", async () => {
    renderPage();
    await screen.findByTestId("health-status");
    await userEvent.click(screen.getByRole("button", { name: "Catch up" }));
    expect(await screen.findByText("Catch-up run")).toBeTruthy();
    expect(api.adminOverview).toHaveBeenCalledTimes(2);
    api.adminCatchUp.mockRejectedValueOnce(new Error("Busy"));
    await userEvent.click(screen.getByRole("button", { name: "Catch up" }));
    expect(await screen.findByText("Busy")).toBeTruthy();
    expect(screen.queryByText("Catch-up run")).toBeNull();
    api.adminCatchUp.mockRejectedValueOnce("odd");
    await userEvent.click(screen.getByRole("button", { name: "Catch up" }));
    expect(await screen.findByText("Failed")).toBeTruthy();
  });

  it("shows the overview error text for a non-Error rejection", async () => {
    api.adminOverview.mockRejectedValueOnce("offline");
    renderPage();
    expect(await screen.findByTestId("admin-api-error")).toHaveTextContent("Admin API unavailable");
  });
});
