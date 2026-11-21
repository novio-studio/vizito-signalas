import { TelegramError } from "../check/telegram";
import type { Env } from "../env";
import { BotApi } from "./api";
import { handleUpdate, type BotOptions, type Update } from "./handler";

export const WEBHOOK_PATH = "/telegram/webhook";
export const SECRET_HEADER = "X-Telegram-Bot-Api-Secret-Token";

function constantTimeEqual(a: string, b: string): boolean {
  const x = new TextEncoder().encode(a);
  const y = new TextEncoder().encode(b);
  if (x.length !== y.length) return false;
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i]! ^ y[i]!;
  return diff === 0;
}

/** Verifies the secret header, then acknowledges at once and processes the update in the background. */
export async function handleWebhook(request: Request, env: Env, ctx: ExecutionContext, options: BotOptions = {}): Promise<Response> {
  if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });
  const secret = env.TELEGRAM_WEBHOOK_SECRET;
  const given = request.headers.get(SECRET_HEADER);
  if (!secret || given === null || !constantTimeEqual(given, secret)) return new Response("Unauthorized", { status: 401 });

  let update: Update;
  try {
    update = (await request.json()) as Update;
  } catch {
    return new Response("ok"); // malformed body: acknowledge so Telegram does not retry
  }
  if (update && typeof update === "object") {
    ctx.waitUntil(
      handleUpdate(env, update, options).catch((error) => {
        console.error(JSON.stringify({ event: "bot_error", update_id: update.update_id, error: String((error as Error)?.message ?? error) }));
      }),
    );
  }
  return new Response("ok");
}

const USER_COMMANDS = [
  { command: "start", description: "Pradėti ir parodyti meniu" },
  { command: "pagalba", description: "Kaip tai veikia" },
  { command: "delete", description: "Ištrinti visus mano duomenis" },
];
const ADMIN_EXTRA = [
  { command: "stats", description: "Statistika" },
  { command: "health", description: "Tikrinimo būklė" },
  { command: "queue", description: "Tikrinimo eilė" },
  { command: "pause", description: "Sustabdyti tikrinimą" },
  { command: "resume", description: "Įjungti tikrinimą" },
];

/** DEV_MODE helper: points the bot's webhook at `<baseUrl>/telegram/webhook` and registers the command menus. */
export async function setupWebhook(env: Env, baseUrl: string | null, fetchFn: typeof fetch = (i, init) => fetch(i, init)): Promise<Response> {
  let base: URL;
  try {
    base = new URL(baseUrl ?? "");
  } catch {
    return Response.json({ error: "pass ?url=https://<public base url>" }, { status: 400 });
  }
  if (base.protocol !== "https:") return Response.json({ error: "url must be https" }, { status: 400 });
  const secret = env.TELEGRAM_WEBHOOK_SECRET;
  if (!secret || !/^[A-Za-z0-9_-]{1,256}$/.test(secret)) {
    return Response.json({ error: "TELEGRAM_WEBHOOK_SECRET must be set (1-256 chars: A-Z a-z 0-9 _ -)" }, { status: 500 });
  }

  const api = new BotApi(fetchFn, env.TELEGRAM_BOT_TOKEN);
  const webhookUrl = new URL(WEBHOOK_PATH, base.origin).href;
  const adminChatId = Number(env.ADMIN_CHAT_ID);
  try {
    await api.call("setWebhook", { url: webhookUrl, secret_token: secret, allowed_updates: ["message", "callback_query"] });
    await api.call("setMyCommands", { commands: USER_COMMANDS, scope: { type: "default" } });
    if (Number.isSafeInteger(adminChatId) && env.ADMIN_CHAT_ID) {
      await api.call("setMyCommands", { commands: [...USER_COMMANDS, ...ADMIN_EXTRA], scope: { type: "chat", chat_id: adminChatId } });
    }
  } catch (error) {
    if (error instanceof TelegramError) return Response.json({ error: error.message }, { status: 502 });
    throw error;
  }
  return Response.json({
    ok: true,
    webhookUrl,
    commands: { default: USER_COMMANDS.length, admin: Number.isSafeInteger(adminChatId) && env.ADMIN_CHAT_ID ? USER_COMMANDS.length + ADMIN_EXTRA.length : null },
  });
}
