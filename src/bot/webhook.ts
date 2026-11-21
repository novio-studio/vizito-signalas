import { TelegramError } from "../check/telegram";
import type { Env } from "../env";
import { ADMIN_COMMAND_LIST } from "./admin";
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
const ADMIN_EXTRA = ADMIN_COMMAND_LIST.map((c) => ({ ...c }));

export const BOT_SHORT_DESCRIPTION = "Praneša, kai e.sveikata atsiranda laisvas laikas pas jūsų gydytoją. Nemokama.";
export const BOT_DESCRIPTION =
  "Sveiki! Aš – Vizito signalas.\n\nPasirinkite gydytoją, vietą ir iki kada jums tinka vizitas – kas 15 minučių tikrinsiu e.sveikata ir parašysiu, kai atsiras laisvas laikas.\n\nRegistruojatės patys e.sveikata svetainėje. Naudotis nemokama. Nesaugau vardų ir asmens kodų.\n\nNorėdami pradėti, spauskite mygtuką apačioje.";

export type ProfileResult = { ok: true } | { ok: false; error: string };

/** One Bot API call of the bot setup (webhook, command menus, profile). Shared by /dev/setup-webhook and scripts/setup-prod.mjs. */
export interface SetupStep {
  name: string;
  method: string;
  body: Record<string, unknown>;
}

/** setWebhook plus the command menus (default scope, and the admin chat scope when adminChatId is given). */
export function webhookSteps(webhookUrl: string, secret: string, adminChatId: number | null, dropPendingUpdates = false): SetupStep[] {
  const steps: SetupStep[] = [
    {
      name: "setWebhook",
      method: "setWebhook",
      body: {
        url: webhookUrl,
        secret_token: secret,
        allowed_updates: ["message", "callback_query"],
        ...(dropPendingUpdates && { drop_pending_updates: true }),
      },
    },
    { name: "setMyCommands (default)", method: "setMyCommands", body: { commands: USER_COMMANDS, scope: { type: "default" } } },
  ];
  if (adminChatId !== null) {
    steps.push({
      name: "setMyCommands (admin)",
      method: "setMyCommands",
      body: { commands: [...USER_COMMANDS, ...ADMIN_EXTRA], scope: { type: "chat", chat_id: adminChatId } },
    });
  }
  return steps;
}

/** The bot's short description and description (default language). */
export function profileSteps(): SetupStep[] {
  return [
    { name: "setMyShortDescription", method: "setMyShortDescription", body: { short_description: BOT_SHORT_DESCRIPTION } },
    { name: "setMyDescription", method: "setMyDescription", body: { description: BOT_DESCRIPTION } },
  ];
}

/** Runs one step; a Telegram failure becomes { ok: false } (other errors propagate). */
export async function runStep(api: BotApi, step: SetupStep): Promise<ProfileResult> {
  try {
    await api.call(step.method, step.body);
    return { ok: true };
  } catch (error) {
    if (error instanceof TelegramError) return { ok: false, error: error.message };
    throw error;
  }
}

/** Sets the bot's short description and description (default language). Each call is reported separately. */
export async function applyBotProfile(api: BotApi): Promise<{ shortDescription: ProfileResult; description: ProfileResult }> {
  const [shortDescription, description] = profileSteps();
  return { shortDescription: await runStep(api, shortDescription!), description: await runStep(api, description!) };
}

/** DEV_MODE helper: points the bot's webhook at `<baseUrl>/telegram/webhook`, registers the command menus and sets the bot profile. */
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
  const hasAdmin = Number.isSafeInteger(adminChatId) && Boolean(env.ADMIN_CHAT_ID);
  for (const step of webhookSteps(webhookUrl, secret, hasAdmin ? adminChatId : null)) {
    const result = await runStep(api, step);
    if (!result.ok) return Response.json({ error: result.error }, { status: 502 });
  }
  const profile = await applyBotProfile(api);
  return Response.json({
    ok: true,
    webhookUrl,
    commands: { default: USER_COMMANDS.length, admin: hasAdmin ? USER_COMMANDS.length + ADMIN_EXTRA.length : null },
    profile,
  });
}
