import http from "node:http";
import type { JWTVerifyGetKey } from "jose";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { MAX_CITEKEYS, bibliography } from "./bibliography.js";
import { checkResults, checkSummary, citekeyAliasesJson, zoteroReads } from "./checks.js";
import type { DB } from "./db.js";
import { AccessError, authorizeRequest, requestAccessConfig, type RequestAccessConfig } from "./http-access.js";
import { VERSION, createServer } from "./mcp.js";
import { adminPage, homePage, libraryQuery } from "./home.js";
import { healthStatus } from "./health.js";
import { FAVICON } from "./favicon.js";
import { holdingsStatus } from "./queries.js";
import type { Refresher } from "./refresh.js";
import { sendWorklist, worklistCount } from "./worklist.js";
import { zoteroStats } from "./stats.js";
import { sendZoteroApi } from "./zotero-api.js";

/**
 * Streamable HTTP at /mcp (stateless: a fresh server per request, JSON responses) and /health, on
 * quote-mcp's pattern. The root library page allows anonymous tunnel browsing; other requests through
 * Cloudflare need a verified Access token. Direct LAN requests don't.
 * On the LAN only (a 404 through Access): the Zotero mirror at /zotero (src/zotero-api.ts), and
 * POST /api/refresh, which refreshes now, so a service that just wrote to Zotero can see it here; and
 * GET /api/checks, the cross-service checks in full (src/checks.ts); GET /api/zotero/stats, each mirrored library
 * in numbers (src/stats.ts); /admin for maintenance (src/home.ts); and /worklist, what they found that needs a
 * person (src/worklist.ts); GET /api/citekey-aliases, the tex.ids aliases Zotero items lack (src/checks.ts).
 */

export interface ServeOptions {
  access?: RequestAccessConfig;
  accessKeys?: JWTVerifyGetKey;
  host: string;
  port: number;
  refresher?: Refresher;
}

export function serveHttp(db: DB, options: ServeOptions): Promise<http.Server> {
  const access = options.access ?? requestAccessConfig(process.env, ["holdings-mcp", "holdings-mcp.localdomain"]);
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    try {
      const { via } = await authorizeRequest(req, url.pathname, access, options.accessKeys);
      // The portal was registered at / before it became a library page. Preserve that
      // authenticated MCP endpoint without sending HTML to its transport requests.
      const rootMcp = url.pathname === "/" && via === "access" && (
        req.method === "POST" || req.method === "OPTIONS" ||
        (req.method === "GET" && (req.headers.accept ?? "").includes("text/event-stream"))
      );
      if (url.pathname === "/favicon.svg") {
        if (req.method !== "GET" && req.method !== "HEAD") return void res.writeHead(405, { allow: "GET, HEAD" }).end();
        return void res.writeHead(200, {
          "content-type": "image/svg+xml; charset=utf-8", "cache-control": "public, max-age=86400",
          "x-content-type-options": "nosniff",
        }).end(req.method === "HEAD" ? undefined : FAVICON);
      }
      if (url.pathname === "/health") {
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(healthStatus(db)));
        return;
      }
      if ((url.pathname === "/" && !rootMcp) || (url.pathname === "/admin" && via === "lan")) {
        if (req.method !== "GET") return void res.writeHead(405, { allow: "GET" }).end();
        if (url.pathname === "/") {
          // Search links readable (?key=quote:761, not ?key=quote%3A761 or ?q=&key=…&has=): compared as the URL parser writes both.
          const query = libraryQuery(url.searchParams);
          const readable = new URL(`/${query ? `?${query}` : ""}`, url).search;
          if (url.search !== readable) return void res.writeHead(302, { location: `/${query ? `?${query}` : ""}`, "cache-control": "no-store" }).end();
        }
        return void res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" }).end(url.pathname === "/admin" ? await adminPage(db) : await homePage(db, process.env, url.searchParams, via === "lan"));
      }
      if (url.pathname.startsWith("/zotero/") || url.pathname === "/api/refresh" || url.pathname === "/api/checks" || url.pathname === "/api/zotero/stats" || url.pathname === "/api/bibliography" || url.pathname === "/api/worklist" || url.pathname === "/api/citekey-aliases" || url.pathname === "/worklist" || url.pathname.startsWith("/worklist/")) {
        if (via !== "lan") return void res.writeHead(404, { "content-type": "application/json" }).end(JSON.stringify({ error: "Not found." }));
        if (url.pathname === "/api/refresh") return await refreshNow(db, options.refresher, req, res);
        if (url.pathname === "/api/checks") return sendChecks(db, req, res, url);
        if (url.pathname === "/api/zotero/stats") {
          const json = { "content-type": "application/json", "cache-control": "no-store" };
          if (req.method !== "GET") return void res.writeHead(405, { ...json, allow: "GET" }).end(JSON.stringify({ error: "GET the stats." }));
          return void res.writeHead(200, json).end(JSON.stringify(zoteroStats(db)));
        }
        if (url.pathname === "/api/bibliography") return sendBibliography(db, req, res, url);
        if (url.pathname === "/api/citekey-aliases") {
          const json = { "content-type": "application/json", "cache-control": "no-store" };
          if (req.method !== "GET") return void res.writeHead(405, { ...json, allow: "GET" }).end(JSON.stringify({ error: "GET the aliases." }));
          return void res.writeHead(200, json).end(JSON.stringify(citekeyAliasesJson(db)));
        }
        if (url.pathname === "/api/worklist" || url.pathname === "/worklist" || url.pathname === "/worklist/dismiss" || url.pathname === "/worklist/restore") return await sendWorklist(db, req, res, url);
        if (url.pathname.startsWith("/worklist/")) return void res.writeHead(404).end();
        return sendZoteroApi(db, req, res, url);
      }
      if (url.pathname !== "/mcp" && !rootMcp) {
        res.writeHead(404).end();
        return;
      }
      if (req.method === "OPTIONS") {
        res.writeHead(204).end();
        return;
      }
      if (req.method !== "POST") {
        // Stateless: no server-initiated stream (GET) and no sessions to end (DELETE).
        res.writeHead(405, { allow: "POST, OPTIONS", "content-type": "application/json" }).end(JSON.stringify({
          jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed." }, id: null,
        }));
        return;
      }
      const mcp = createServer(db);
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      res.on("close", () => {
        void transport.close();
        void mcp.close();
      });
      await mcp.connect(transport);
      await transport.handleRequest(req, res);
    } catch (error) {
      if (error instanceof AccessError) {
        if (!res.headersSent) res.writeHead(error.status, { "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify({ error: error.message }));
        return;
      }
      console.error(error);
      if (!res.headersSent) res.writeHead(500).end();
    }
  });
  return new Promise((resolve) => server.listen(options.port, options.host, () => {
    const a = server.address();
    console.error(`holdings-mcp ${VERSION} listening on ${typeof a === "object" && a ? `${a.address}:${a.port}` : options.port} (/mcp, /health)`);
    resolve(server);
  }));
}

async function refreshNow(db: DB, refresher: Refresher | undefined, req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  const json = { "content-type": "application/json", "cache-control": "no-store" };
  if (req.method !== "POST") return void res.writeHead(405, { ...json, allow: "POST" }).end(JSON.stringify({ error: "POST to refresh." }));
  if (!refresher) return void res.writeHead(503, json).end(JSON.stringify({ error: "This server doesn't refresh." }));
  const r = await refresher.now();
  const errors = holdingsStatus(db).feeds.filter((f) => f.error).map((f) => f.error);
  res.writeHead(200, json).end(JSON.stringify({ changed: r.changed, ...(r.works !== undefined ? { works: r.works } : {}), errors }));
}

function sendChecks(db: DB, req: http.IncomingMessage, res: http.ServerResponse, url: URL): void {
  const json = { "content-type": "application/json", "cache-control": "no-store" };
  if (req.method !== "GET") return void res.writeHead(405, { ...json, allow: "GET" }).end(JSON.stringify({ error: "GET the checks." }));
  const since = url.searchParams.get("since") ?? undefined;
  if (since !== undefined && Number.isNaN(Date.parse(since))) return void res.writeHead(400, json).end(JSON.stringify({ error: `since must be a time, not "${since}".` }));
  // Findings store ISO times, so a since in any other form compares by the instant it means.
  const iso = since === undefined ? undefined : new Date(since).toISOString();
  res.writeHead(200, json).end(JSON.stringify({ summary: checkSummary(db), checks: checkResults(db, iso), zotero_readers: zoteroReads(db) }));
}

function sendBibliography(db: DB, req: http.IncomingMessage, res: http.ServerResponse, url: URL): void {
  const json = { "content-type": "application/json", "cache-control": "no-store" };
  if (req.method !== "GET") return void res.writeHead(405, { ...json, allow: "GET" }).end(JSON.stringify({ error: "GET a bibliography." }));
  const list = (name: string) => url.searchParams.getAll(name).flatMap((v) => v.split(",")).map((k) => k.trim()).filter(Boolean);
  const citekeys = list("citekeys");
  const keys = list("keys");
  if (!citekeys.length && !keys.length) return void res.writeHead(400, json).end(JSON.stringify({ error: "Name the works to describe: citekeys=<citekey>[,<citekey>…], or keys=zotero:<library>/<item key>[,…]." }));
  if (citekeys.length + keys.length > MAX_CITEKEYS) return void res.writeHead(400, json).end(JSON.stringify({ error: `At most ${MAX_CITEKEYS} citekeys and keys to a request, not ${citekeys.length + keys.length}.` }));
  res.writeHead(200, json).end(JSON.stringify(bibliography(db, citekeys, keys)));
}

export async function serveStdio(db: DB): Promise<void> {
  await createServer(db).connect(new StdioServerTransport());
}
