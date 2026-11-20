import { runProbe } from "./ipr/probe";

export default {
  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/probe") {
      const result = await runProbe();
      return Response.json(result, { status: "error" in result ? 502 : 200 });
    }
    return new Response("Not found", { status: 404 });
  },
} satisfies ExportedHandler;
