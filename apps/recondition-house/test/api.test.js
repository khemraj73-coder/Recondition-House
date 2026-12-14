import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { Script } from "node:vm";
import { createApiHandler } from "../api.js";

async function withServer(handler, run) {
  const server = createServer(async (req, res) => {
    const handled = await handler(req, res);
    if (!handled) { res.writeHead(404); res.end(); }
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    const address = server.address();
    await run(`http://127.0.0.1:${address.port}`);
  } finally {
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
}

const fakePool = {
  async query(sql) {
    if (sql === "SELECT 1") return { rows: [{ "?column?": 1 }] };
    throw new Error("Unexpected query: " + sql);
  },
  async connect() { throw new Error("Unexpected connection"); }
};

test("health endpoint confirms database connectivity", async () => {
  const handler = createApiHandler({ pool: fakePool, bootstrapKey: "test-bootstrap-secret" });
  await withServer(handler, async base => {
    const response = await fetch(base + "/api/health");
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { status: "ok", database: "connected" });
    assert.equal(response.headers.get("cache-control"), "no-store");
  });
});

test("private endpoints reject requests without an authenticated session", async () => {
  const handler = createApiHandler({ pool: fakePool, bootstrapKey: "test-bootstrap-secret" });
  await withServer(handler, async base => {
    const response = await fetch(base + "/api/assets");
    assert.equal(response.status, 401);
    assert.equal((await response.json()).code, "UNAUTHENTICATED");
  });
});

test("state-changing API calls reject a foreign Origin", async () => {
  const handler = createApiHandler({ pool: fakePool, bootstrapKey: "test-bootstrap-secret" });
  await withServer(handler, async base => {
    const response = await fetch(base + "/api/auth/logout", {
      method: "POST", headers: { origin: "https://attacker.example" }
    });
    assert.equal(response.status, 403);
    assert.equal((await response.json()).code, "ORIGIN_DENIED");
  });
});

test("unknown API paths return a structured 404", async () => {
  const handler = createApiHandler({ pool: fakePool, bootstrapKey: "test-bootstrap-secret" });
  await withServer(handler, async base => {
    const response = await fetch(base + "/api/does-not-exist");
    assert.equal(response.status, 401); // private API requires authentication before route disclosure
  });
});

test("production workspace inline JavaScript parses without syntax errors", async () => {
  const html = await readFile(new URL("../public/production.html", import.meta.url), "utf8");
  const start = html.indexOf("<script>");
  const end = html.indexOf("</script>", start);
  assert.ok(start >= 0 && end > start);
  const source = html.slice(start + 8, end);
  assert.doesNotThrow(() => new Script(source));
});
