import type { Env } from "../env";

const KEY = "simulate_ipr_failure";

/** DEV_MODE only: turns the simulated portal outage on or off. */
export async function setSimulatedFailure(db: D1Database, on: boolean): Promise<void> {
  await (on
    ? db.prepare(`INSERT INTO settings (key, value) VALUES (?1, '1') ON CONFLICT(key) DO UPDATE SET value = '1'`).bind(KEY)
    : db.prepare(`DELETE FROM settings WHERE key = ?1`).bind(KEY)
  ).run();
}

/** True only when DEV_MODE is '1' and the flag is set; never active otherwise. */
export async function simulatingFailure(env: Pick<Env, "DB" | "DEV_MODE">): Promise<boolean> {
  if (env.DEV_MODE !== "1") return false;
  return (await env.DB.prepare(`SELECT value FROM settings WHERE key = ?1`).bind(KEY).first<{ value: string }>())?.value === "1";
}

/** Stands in for the network while the outage is simulated: every request answers HTTP 503. */
export const failingFetch: typeof fetch = async () => new Response("simulated outage", { status: 503 });
