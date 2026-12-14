import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { createApiHandler } from "./api.js";

const root = resolve(fileURLToPath(new URL("./public", import.meta.url)));
let apiHandler;
if (process.env.DATABASE_URL) {
  const { Pool } = await import("pg");
  const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    max: Number(process.env.PG_POOL_MAX || 10),
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 5000,
    ...(process.env.PGSSL === "require" ? { ssl: { rejectUnauthorized: true } } : {})
  });
  pool.on("error", error => console.error("PostgreSQL pool error:", error));
  apiHandler = createApiHandler({ pool, bootstrapKey: process.env.RH_BOOTSTRAP_KEY });
} else {
  apiHandler = async (req, res) => {
    if (!String(req.url || "").startsWith("/api/")) return false;
    res.writeHead(503, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
    res.end(JSON.stringify({ error: "Database is not configured", code: "DATABASE_NOT_CONFIGURED" }));
    return true;
  };
}

const server = createServer(async (req, res) => {
  try {
    if (await apiHandler(req, res)) return;
    const pathname = decodeURIComponent(new URL(req.url || "/", "http://127.0.0.1").pathname);
    const relative = pathname === "/" ? "production.html" : pathname.replace(/^\\/+/, "");
    const target = resolve(root, relative);
    if (target !== root && !target.startsWith(root + sep)) throw new Error("Invalid path");
    const body = await readFile(target);
    const type = target.endsWith(".html") ? "text/html; charset=utf-8" : target.endsWith(".css") ? "text/css; charset=utf-8" : target.endsWith(".js") ? "text/javascript; charset=utf-8" : "application/octet-stream";
    res.writeHead(200, {
      "content-type": type,
      "x-content-type-options": "nosniff",
      "referrer-policy": "strict-origin-when-cross-origin",
      "permissions-policy": "camera=(), microphone=(), geolocation=()",
      "content-security-policy": "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'"
    });
    res.end(body);
  } catch {
    res.writeHead(404, { "content-type": "text/plain; charset=utf-8", "x-content-type-options": "nosniff" });
    res.end("Not found");
  }
});
const port = Number(process.env.PORT || 4180);
server.listen(port, process.env.HOST || "127.0.0.1", () => console.log(`Recondition House: listening on ${port}`));
