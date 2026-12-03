import { vilniusDate } from "../check/time";

export type DailyCounter = "new_users" | "watches_created" | "notifications_sent" | "bookings_reported";

/**
 * Adds one to today's (Europe/Vilnius) total in daily_stats. Never throws: a failed count must not break the
 * user flow or a check run. The log line carries no chat id.
 */
export async function countDaily(db: D1Database, counter: DailyCounter, now: number, log: (line: string) => void = (line) => console.log(line)): Promise<void> {
  try {
    await db
      .prepare(`INSERT INTO daily_stats (day, ${counter}) VALUES (?1, 1) ON CONFLICT(day) DO UPDATE SET ${counter} = ${counter} + 1`)
      .bind(vilniusDate(now))
      .run();
  } catch (error) {
    log(JSON.stringify({ event: "daily_stats_failed", counter, error: String((error as Error)?.message ?? error) }));
  }
}
