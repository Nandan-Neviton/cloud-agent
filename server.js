// Plain node:http server for Render: serves index.html and routes /api/fire to the Vercel handler.
import http from "node:http";
import { readFile } from "node:fs/promises";
import handler from "./api/fire.js";

const MAX_BODY = 20 * 1024;
const INDEX_URL = new URL("./index.html", import.meta.url);

// Add Vercel-style res.status() and res.json() helpers.
function withHelpers(res) {
  res.status = (code) => {
    res.statusCode = code;
    return res;
  };
  res.json = (obj) => {
    if (res.headersSent) return res;
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.end(JSON.stringify(obj));
    return res;
  };
  return res;
}

// Resolves to the body string, or null if it exceeded MAX_BODY.
function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        req.removeAllListeners("data");
        req.resume();
        resolve(null);
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

async function route(req, res) {
  const path = new URL(req.url, "http://localhost").pathname;

  if (req.method === "GET" && (path === "/" || path === "/index.html")) {
    const html = await readFile(INDEX_URL);
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    return res.end(html);
  }

  if (path === "/api/fire") {
    if (req.method === "POST") {
      const raw = await readBody(req);
      if (raw === null) {
        res.setHeader("Connection", "close");
        return res.status(413).json({ error: "Body too large" });
      }
      try {
        req.body = raw ? JSON.parse(raw) : {};
      } catch {
        req.body = raw; // handler returns 400 for invalid JSON
      }
    }
    return handler(req, res);
  }

  return res.status(404).json({ error: "Not found" });
}

const server = http.createServer(async (req, res) => {
  withHelpers(res);
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Content-Security-Policy", "frame-ancestors 'none'");
  try {
    await route(req, res);
  } catch {
    if (!res.headersSent) res.status(500).json({ error: "Internal error" });
    else res.end();
  }
});

const port = Number(process.env.PORT) || 3000;
server.listen(port, () => console.log(`Listening on port ${port}`));
