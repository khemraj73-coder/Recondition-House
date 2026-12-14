import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
const root = resolve(fileURLToPath(new URL("./public", import.meta.url)));
const server = createServer(async (req, res) => {
  try {
    const pathname = decodeURIComponent(new URL(req.url || "/", "http://127.0.0.1").pathname);
    const relative = pathname === "/" ? "index.html" : pathname.replace(/^\\/+/, "");
    const target = resolve(root, relative);
    if (target !== root && !target.startsWith(root + sep)) throw new Error("Invalid path");
    const body = await readFile(target);
    const type = target.endsWith(".html") ? "text/html; charset=utf-8" : target.endsWith(".css") ? "text/css; charset=utf-8" : "text/javascript; charset=utf-8";
    res.writeHead(200, { "content-type": type, "x-content-type-options": "nosniff", "content-security-policy": "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:" });
    res.end(body);
  } catch { res.writeHead(404, { "content-type": "text/plain; charset=utf-8", "x-content-type-options": "nosniff" }); res.end("Not found"); }
});
server.listen(4180, "127.0.0.1", () => console.log("Recondition House preview: http://127.0.0.1:4180"));
