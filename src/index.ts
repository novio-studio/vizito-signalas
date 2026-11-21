import { handleWebhook, setupWebhook, WEBHOOK_PATH } from "./bot/webhook";
import { runChecks } from "./check/run";
import { ageWatch, seed, unseed } from "./dev/seed";
import { setSimulatedFailure } from "./dev/simulate";
import type { Env } from "./env";
import { runProbe } from "./ipr/probe";
import { maybeRefreshInstitutions } from "./ipr/refresh";

export default {
  async fetch(request, env, ctx): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === WEBHOOK_PATH) return handleWebhook(request, env, ctx);
    if (env.DEV_MODE === "1" && request.method === "GET" && url.pathname === "/dev/setup-webhook") {
      return setupWebhook(env, url.searchParams.get("url"));
    }
    if (env.DEV_MODE === "1" && request.method === "GET" && url.pathname === "/probe") {
      const result = await runProbe();
      return Response.json(result, { status: "error" in result ? 502 : 200 });
    }
    if (env.DEV_MODE === "1" && request.method === "GET" && url.pathname === "/dev/seed") {
      const adminChatId = Number(env.ADMIN_CHAT_ID);
      if (!Number.isSafeInteger(adminChatId)) return Response.json({ error: "ADMIN_CHAT_ID is not set" }, { status: 500 });
      return Response.json(await seed(env.DB, adminChatId));
    }
    if (env.DEV_MODE === "1" && request.method === "GET" && url.pathname === "/dev/unseed") {
      const id = Number(url.searchParams.get("id"));
      if (!Number.isSafeInteger(id) || id <= 0) return Response.json({ error: "id must be a positive integer" }, { status: 400 });
      const deleted = await unseed(env.DB, id);
      return Response.json({ id, deleted }, { status: deleted ? 200 : 404 });
    }
    if (env.DEV_MODE === "1" && request.method === "GET" && url.pathname === "/dev/age") {
      const id = Number(url.searchParams.get("id"));
      if (!Number.isSafeInteger(id) || id <= 0) return Response.json({ error: "id must be a positive integer" }, { status: 400 });
      const untilDate = await ageWatch(env.DB, id);
      return Response.json(untilDate ? { id, until_date: untilDate } : { id, error: "no active or paused watch with this id" }, { status: untilDate ? 200 : 404 });
    }
    if (env.DEV_MODE === "1" && request.method === "GET" && url.pathname === "/dev/simulate-ipr-failure") {
      const on = url.searchParams.get("on");
      if (on !== "1" && on !== "0") return Response.json({ error: "on must be 1 or 0" }, { status: 400 });
      await setSimulatedFailure(env.DB, on === "1");
      return Response.json({ simulateIprFailure: on === "1" });
    }
    return new Response("Not found", { status: 404 });
  },

  async scheduled(_controller, env, ctx): Promise<void> {
    ctx.waitUntil(runChecks(env).then((report) => maybeRefreshInstitutions(env, report)));
  },
} satisfies ExportedHandler<Env>;
