import type { AdminRow } from "./useAdminData";

/** Colour for the health status: lime when healthy, magenta when failed, amber otherwise. */
export function healthStatusClass(status: unknown): string {
  if (status === "healthy") return "text-lime";
  return status === "failed" ? "text-magenta" : "text-amber";
}

/** Whole minutes and remaining seconds for a match span, as shown in the speed estimate. */
export function matchSpanEstimate(matchMinutes: number, secondsPerMinute: number) {
  const total = matchMinutes * secondsPerMinute;
  return { minutes: Math.round(total / 60), seconds: total % 60 };
}

/** The stall summary line for a recovery status. */
export function stallSummary(recovery: AdminRow): string {
  if (!recovery.hasStalls) return "none detected";
  const matches = ((recovery.stalledMatches as unknown[]) || []).length;
  const rounds = ((recovery.stalledRounds as unknown[]) || []).length;
  return `${matches} matches, ${rounds} rounds`;
}

/** The create-user request body from the form fields; missing fields are sent as "". */
export function createUserBody(fd: FormData) {
  return {
    email: String(fd.get("email") || ""),
    password: String(fd.get("password") || ""),
    display_name: String(fd.get("display_name") || ""),
    reason: "admin create",
  };
}

/** Retention presets in days; 0 means never delete. */
export const RETENTION_PRESETS = [0, 7, 30, 90];
