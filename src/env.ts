export interface Env {
  DB: D1Database;
  TELEGRAM_BOT_TOKEN: string;
  ADMIN_CHAT_ID?: string;
  /** Must equal the X-Telegram-Bot-Api-Secret-Token header on webhook calls. */
  TELEGRAM_WEBHOOK_SECRET?: string;
  /** "1" enables /dev/* routes. Set only in .dev.vars. */
  DEV_MODE?: string;
}
