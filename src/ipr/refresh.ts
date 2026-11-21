import type { RunReport } from "../check/run";
import { SUBREQUEST_BUDGET } from "../check/run";
import type { Env } from "../env";
import { institutionsFresh, refreshInstitutions } from "./reference";

export interface RefreshOptions {
  fetch?: typeof fetch;
  now?: number;
  log?: (line: string) => void;
}

/**
 * After a scheduled check run: refreshes the institutions table at most once per 24 h, and only
 * when the run was light (not skipped, nothing deferred, at most half the request budget used),
 * so the extra ~700 KB download and parse never competes with checks.
 */
export async function maybeRefreshInstitutions(env: Env, report: RunReport, options: RefreshOptions = {}): Promise<"refreshed" | "fresh" | "busy" | "failed"> {
  const now = options.now ?? Date.now();
  const log = options.log ?? ((line) => console.log(line));
  if (report.skipped || report.groupsDeferred > 0 || report.subrequests > SUBREQUEST_BUDGET / 2) return "busy";
  try {
    if (await institutionsFresh(env.DB, now)) return "fresh";
    const count = await refreshInstitutions(env.DB, options.fetch ?? ((i, init) => fetch(i, init)), now);
    log(JSON.stringify({ event: "institutions_refreshed", count }));
    return "refreshed";
  } catch (error) {
    log(JSON.stringify({ event: "institutions_refresh_failed", error: String((error as Error)?.message ?? error) }));
    return "failed";
  }
}
