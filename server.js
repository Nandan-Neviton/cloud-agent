// Plain node:http server for Render (and local runs): serves index.html and routes the API
// handlers that Vercel runs from api/*. See CONTRACT.md "Page, headers, CSP".
import http from "node:http";
import { loginHandler, logoutHandler } from "./lib/auth.js";
import fireHandler from "./api/fire.js";
import { listTasksHandler, taskDetailHandler } from "./lib/github.js";
import { sendJson } from "./lib/http.js";
import { cspFor, securityHeaders, readIndexHtml } from "./scripts/csp.mjs";

const MAX_BODY = 20 * 1024;

// index.html is read once; the CSP hashes are computed from exactly the bytes we serve.
const INDEX_HTML = readIndexHtml();
const INDEX_BYTES = Buffer.from(INDEX_HTML, "utf8");
const HEADERS = securityHeaders(cspFor(INDEX_HTML));

// Exact API routes → handler. /api/tasks/:n is matched separately below.
const ROUTES = {
  "/api/login": loginHandler,
  "/api/logout": logoutHandler,
  "/api/fire": fireHandler,
  "/api/tasks": listTasksHandler,
};

// Vercel-style res.status()/res.json() for any handler that still uses them.
function withHelpers(res) {
  res.status = (code) => {
    res.statusCode = code;
    return res;
  };
  res.json = (obj) => {
    sendJson(res, res.statusCode || 200, obj);
    return res;
  };
  return res;
}

// Resolves to the body string, or null once it grows past MAX_BODY.
function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    const onData = (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        req.off("data", onData);
        req.resume(); // drain the rest; the response closes the connection
        resolve(null);
        return;
      }
      chunks.push(chunk);
    };
    req.on("data", onData);
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function servePage(req, res) {
  if (req.method !== "GET" && req.method !== "HEAD") {
    return sendJson(res, 405, { error: "Use GET" }, { Allow: "GET, HEAD" });
  }
  res.statusCode = 200;
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Content-Length", INDEX_BYTES.length);
  res.end(req.method === "HEAD" ? undefined : INDEX_BYTES);
}

function safeDecode(s) {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

async function route(req, res) {
  const path = new URL(req.url, "http://localhost").pathname;

  if (path === "/" || path === "/index.html") return servePage(req, res);

  let handler = ROUTES[path];
  req.query = {};
  const m = /^\/api\/tasks\/([^/]*)$/.exec(path);
  if (!handler && m) {
    handler = taskDetailHandler;
    req.query = { n: safeDecode(m[1]) };
  }
  if (!handler) return sendJson(res, 404, { error: "Not found" });

  if (req.method === "POST") {
    const raw = await readBody(req);
    if (raw === null) {
      return sendJson(res, 413, { error: "Body too large" }, { Connection: "close" });
    }
    req.body = raw;
  }
  return handler(req, res);
}

const server = http.createServer(async (req, res) => {
  withHelpers(res);
  for (const [k, v] of Object.entries(HEADERS)) res.setHeader(k, v);
  try {
    await route(req, res);
  } catch {
    // Never echo the error: it could contain a URL or a secret.
    if (!res.headersSent) sendJson(res, 500, { error: "Internal error" });
    else res.end();
  }
});

const port = Number(process.env.PORT) || 3000;
server.listen(port, () => console.log(`Listening on port ${port}`));
