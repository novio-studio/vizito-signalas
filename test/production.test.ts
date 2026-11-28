import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import worker from "../src/index";
import type { Env } from "../src/env";
import { createTestDb } from "./d1";

const DEV_ROUTES = ["/dev/setup-webhook?url=https://x.test", "/dev/seed", "/dev/unseed?id=1", "/dev/age?id=1", "/dev/simulate-ipr-failure?on=1", "/dev/demo?chat=1", "/dev/demo-clear?chat=1","/dev/", "/dev/unknown", "/probe"];

const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext;

function wranglerConfig(): any {
  const text = readFileSync("wrangler.jsonc", "utf8");
  return JSON.parse(text.replace(/^\s*\/\/.*$/gm, ""));
}

describe("production config", () => {
  it("returns 404 on every /dev/* route and /probe when DEV_MODE is not set", async () => {
    const env: Env = { DB: createTestDb(), TELEGRAM_BOT_TOKEN: "1:x", ADMIN_CHAT_ID: "111", TELEGRAM_WEBHOOK_SECRET: "s" };
    for (const path of DEV_ROUTES) {
      for (const method of ["GET", "POST"]) {
        const response = await worker.fetch!(new Request(`https://vizitosignalas.novio.studio${path}`, { method }) as any, env, ctx);
        expect(response.status, `${method} ${path}`).toBe(404);
      }
    }
  });

  it("wrangler.jsonc ships no DEV_MODE, no workers.dev and one D1 binding", () => {
    const config = wranglerConfig();
    expect(config.vars?.DEV_MODE).toBeUndefined();
    expect(config.env).toBeUndefined();
    expect(config.workers_dev).toBe(false);
    expect(config.preview_urls).toBe(false);
    expect(config.d1_databases).toHaveLength(1);
    expect(config.d1_databases[0].binding).toBe("DB");
  });
});
