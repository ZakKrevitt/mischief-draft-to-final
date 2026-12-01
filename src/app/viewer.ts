/**
 * The viewer: a small local page to watch the draft takes, star one, and see the
 * draft and the final side by side with both costs. No dependencies.
 *
 *   npm run view          http://localhost:4173  (PORT=5000 npm run view to change it)
 *
 * It only reads runs/ and writes the starred take. It never calls OpenRouter, so
 * nothing on the page can spend money; the final is a CLI step you confirm.
 */

import { createReadStream, existsSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { extname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_FINAL_MODEL, estimateFinalCostUsd } from "./seedance.ts";
import { RUNS_DIR, listSessions, loadSession, saveSession, star, totals, type Session } from "./session.ts";

const HTML = fileURLToPath(new URL("./viewer.html", import.meta.url));
const TYPES: Record<string, string> = { ".mp4": "video/mp4", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp" };

const withTotals = (s: Session) => ({
  ...s,
  totals: totals(s),
  finalEstimateUsd: estimateFinalCostUsd(DEFAULT_FINAL_MODEL, 5, "720p"),
  finalModel: DEFAULT_FINAL_MODEL,
});

export function handler(runsDir = RUNS_DIR) {
  const root = resolve(runsDir);
  return async (req: IncomingMessage, res: ServerResponse) => {
    try {
      // Only this machine's browser, through localhost, may talk to the viewer. This blocks
      // DNS-rebinding (a foreign Host) and other sites posting to it (a foreign Origin).
      if (!isLocalHost(req.headers.host)) return json(res, 403, { error: "The viewer only answers on localhost." });
      if (req.headers.origin !== undefined && !isOwnOrigin(req.headers.origin, req.headers.host!)) {
        return json(res, 403, { error: "Requests from other sites are refused." });
      }
      if (req.method === "POST" && !/^application\/json\s*(;|$)/i.test(req.headers["content-type"] ?? "")) {
        return json(res, 415, { error: "Send application/json." });
      }
      const url = new URL(req.url ?? "/", "http://localhost");
      if (req.method === "GET" && url.pathname === "/") {
        return send(res, 200, await readFile(HTML), "text/html; charset=utf-8");
      }
      if (req.method === "GET" && url.pathname === "/api/sessions") {
        return json(res, 200, (await listSessions()).map(withTotals));
      }
      const starMatch = url.pathname.match(/^\/api\/sessions\/([a-z0-9-]+)\/star$/);
      if (req.method === "POST" && starMatch) {
        const body = JSON.parse((await readBody(req)) || "{}");
        const session = star(await loadSession(starMatch[1]!), Number(body.take));
        await saveSession(session);
        return json(res, 200, withTotals(session));
      }
      if (req.method === "GET" && url.pathname.startsWith("/files/")) {
        const file = resolve(root, decodeURIComponent(url.pathname.slice("/files/".length)));
        // Serve only files inside runs/.
        if (!file.startsWith(root + sep) || !existsSync(file) || !statSync(file).isFile()) return json(res, 404, { error: "Not found" });
        return sendFile(req, res, file);
      }
      json(res, 404, { error: "Not found" });
    } catch (err) {
      json(res, 400, { error: (err as Error).message });
    }
  };
}

const LOCAL_NAMES = new Set(["localhost", "127.0.0.1", "[::1]"]);

function isLocalHost(host: string | undefined): boolean {
  if (!host) return false;
  return LOCAL_NAMES.has(host.replace(/:\d+$/, "").toLowerCase());
}

/** The viewer's own page: http, a local name, and the same port the request came in on. */
function isOwnOrigin(origin: string, host: string): boolean {
  try {
    const u = new URL(origin);
    const port = (h: string) => h.match(/:(\d+)$/)?.[1] ?? "80";
    return u.protocol === "http:" && isLocalHost(u.host) && port(u.host) === port(host);
  } catch {
    return false;
  }
}

/** Video needs range requests so the browser can loop and seek. */
function sendFile(req: IncomingMessage, res: ServerResponse, file: string) {
  const size = statSync(file).size;
  const type = TYPES[extname(file).toLowerCase()] ?? "application/octet-stream";
  const range = req.headers.range?.match(/^bytes=(\d*)-(\d*)$/);
  if (range && (range[1] || range[2])) {
    // "bytes=-500" is the last 500 bytes; a start past the end is unsatisfiable.
    const start = range[1] ? Number(range[1]) : Math.max(0, size - Number(range[2]));
    const end = range[1] && range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
    if (start >= size || start > end) {
      res.writeHead(416, { "Content-Range": `bytes */${size}` });
      res.end();
      return;
    }
    res.writeHead(206, { "Content-Type": type, "Content-Range": `bytes ${start}-${end}/${size}`, "Accept-Ranges": "bytes", "Content-Length": end - start + 1 });
    createReadStream(file, { start, end }).pipe(res);
    return;
  }
  res.writeHead(200, { "Content-Type": type, "Content-Length": size, "Accept-Ranges": "bytes" });
  createReadStream(file).pipe(res);
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((ok, fail) => {
    let data = "";
    req.on("data", (c) => {
      data += c;
      if (data.length > 10_000) fail(new Error("Body too large"));
    });
    req.on("end", () => ok(data));
    req.on("error", fail);
  });
}

const send = (res: ServerResponse, status: number, body: string | Buffer, type: string) => {
  res.writeHead(status, { "Content-Type": type, "Cache-Control": "no-store" });
  res.end(body);
};
const json = (res: ServerResponse, status: number, body: unknown) => send(res, status, JSON.stringify(body), "application/json");

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT ?? 4173);
  // Bound to localhost only: the page can change your sessions.
  createServer(handler()).listen(port, "127.0.0.1", () => {
    console.log(`Viewer on http://localhost:${port}  (reading ${join(RUNS_DIR, "")})`);
  });
}
