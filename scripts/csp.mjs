// Security headers and the Content-Security-Policy for index.html.
// server.js imports cspFor()/securityHeaders(); `npm run csp` rewrites vercel.json with them.
// The CSP allows only the inline <script> and <style> of index.html, by sha256 hash.
import crypto from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = new URL("../", import.meta.url);

const sha256 = (text) => `'sha256-${crypto.createHash("sha256").update(text, "utf8").digest("base64")}'`;

// Text of every inline element `tag` (elements with a src= attribute are skipped).
export function inlineBlocks(html, tag) {
  const re = new RegExp(`<${tag}(\\s[^>]*)?>([\\s\\S]*?)</${tag}\\s*>`, "gi");
  const out = [];
  for (const m of String(html).matchAll(re)) {
    if (/\ssrc\s*=/i.test(m[1] || "")) continue;
    out.push(m[2]);
  }
  return out;
}

// The CSP header value for this page. No inline script/style → 'none' for that directive.
export function cspFor(html) {
  const scripts = inlineBlocks(html, "script").map(sha256);
  const styles = inlineBlocks(html, "style").map(sha256);
  return [
    "default-src 'self'",
    `script-src ${scripts.join(" ") || "'none'"}`,
    `style-src ${styles.join(" ") || "'none'"}`,
    "img-src 'self' data:",
    "connect-src 'self'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join("; ");
}

// Headers sent on every response (page and API).
export function securityHeaders(csp) {
  return {
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "X-Frame-Options": "DENY",
    "Strict-Transport-Security": "max-age=31536000",
    "Content-Security-Policy": csp,
  };
}

export function readIndexHtml() {
  return readFileSync(new URL("index.html", ROOT), "utf8");
}

// The vercel.json content these headers produce.
export function vercelConfig(html = readIndexHtml()) {
  const headers = securityHeaders(cspFor(html));
  return {
    headers: [
      {
        source: "/(.*)",
        headers: Object.entries(headers).map(([key, value]) => ({ key, value })),
      },
      {
        source: "/",
        headers: [{ key: "Cache-Control", value: "no-cache" }],
      },
      {
        source: "/index.html",
        headers: [{ key: "Cache-Control", value: "no-cache" }],
      },
    ],
  };
}

export const vercelJsonText = (html) => JSON.stringify(vercelConfig(html), null, 2) + "\n";

// `node scripts/csp.mjs` (npm run csp): rewrite vercel.json, or with --check exit 1 if stale.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const file = fileURLToPath(new URL("vercel.json", ROOT));
  const want = vercelJsonText(readIndexHtml());
  let have = "";
  try {
    have = readFileSync(file, "utf8");
  } catch {}
  if (process.argv.includes("--check")) {
    if (have !== want) {
      console.error("vercel.json is stale: run `npm run csp`");
      process.exit(1);
    }
    console.log("vercel.json is up to date");
  } else if (have === want) {
    console.log("vercel.json already up to date");
  } else {
    writeFileSync(file, want);
    console.log("vercel.json updated with the current CSP hashes");
  }
}
