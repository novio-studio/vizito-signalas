import type { Env } from "../env";

const KEY = "simulate_ipr_failure";
/** Set when the simulation is turned off: the next run checks every group once, ignoring due time and backoff. */
const FORCE_ONCE_KEY = "simulate_force_once";

const setFlag = (db: D1Database, key: string) =>
  db.prepare(`INSERT INTO settings (key, value) VALUES (?1, '1') ON CONFLICT(key) DO UPDATE SET value = '1'`).bind(key);
const clearFlag = (db: D1Database, key: string) => db.prepare(`DELETE FROM settings WHERE key = ?1`).bind(key);

/** DEV_MODE only: turns the simulated portal outage on or off. */
export async function setSimulatedFailure(db: D1Database, on: boolean): Promise<void> {
  await db.batch(on ? [setFlag(db, KEY), clearFlag(db, FORCE_ONCE_KEY)] : [clearFlag(db, KEY), setFlag(db, FORCE_ONCE_KEY)]);
}

export interface SimulationMode {
  /** Every IPR request fails as HTTP 503. */
  failing: boolean;
  /** Every active group is attempted this run, ignoring the due rule and backoff. */
  force: boolean;
}

/**
 * The run's simulation mode; never active unless DEV_MODE is '1'. Consumes the one-off forced run that
 * follows turning the simulation off.
 */
export async function simulationMode(env: Pick<Env, "DB" | "DEV_MODE">): Promise<SimulationMode> {
  if (env.DEV_MODE !== "1") return { failing: false, force: false };
  const rows = await env.DB.prepare(`SELECT key FROM settings WHERE key IN (?1, ?2) AND value = '1'`).bind(KEY, FORCE_ONCE_KEY).all<{ key: string }>();
  const keys = new Set(rows.results.map((r) => r.key));
  const failing = keys.has(KEY);
  const forceOnce = keys.has(FORCE_ONCE_KEY);
  if (forceOnce) await clearFlag(env.DB, FORCE_ONCE_KEY).run();
  return { failing, force: failing || forceOnce };
}

/** True only when DEV_MODE is '1' and the flag is set; never active otherwise. */
export async function simulatingFailure(env: Pick<Env, "DB" | "DEV_MODE">): Promise<boolean> {
  if (env.DEV_MODE !== "1") return false;
  return (await env.DB.prepare(`SELECT value FROM settings WHERE key = ?1`).bind(KEY).first<{ value: string }>())?.value === "1";
}

/** Stands in for the network while the outage is simulated: every request answers HTTP 503. */
export const failingFetch: typeof fetch = async () => new Response("simulated outage", { status: 503 });
