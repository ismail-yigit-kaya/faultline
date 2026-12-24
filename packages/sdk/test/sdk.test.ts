import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, beforeEach, test } from "node:test";
import { Client, type FaultlineEvent } from "../src/index.ts";

let server: http.Server;
let dsn = "";
let received: FaultlineEvent[] = [];
let statuses: number[] = [];
before(async () => {
  server = http.createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    received.push(...JSON.parse(raw).events);
    res.writeHead(statuses.shift() ?? 202).end();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  dsn = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
});
after(() => { server.closeAllConnections(); server.close(); });
beforeEach(() => { received = []; statuses = []; });

test("sends errors with context, in batches", async () => {
  const client = new Client({ dsn, release: "r1" });
  client.setUser("u1");
  client.addBreadcrumb("nav", "/cart");
  for (let i = 0; i < 25; i++) client.captureException(new TypeError(`boom ${i}`), { tags: { a: "b" } });
  assert.equal(await client.flush(), true);
  assert.equal(received.length, 25);
  const e = received[0]!;
  assert.deepEqual([e.type, e.message, e.release, e.user, e.tags, e.breadcrumbs[0]!.message], ["TypeError", "boom 0", "r1", "u1", { a: "b" }, "/cart"]);
  assert.match(e.stack, /sdk\.test\.ts/);
});

test("keeps events after a server failure and resends the same ids", async () => {
  const client = new Client({ dsn });
  statuses = [503];
  client.captureMessage("hello");
  assert.equal(await client.flush(), false);
  assert.equal(await client.flush(), true);
  assert.equal(received.length, 2);
  assert.equal(received[0]!.id, received[1]!.id);
});

test("drops events the server rejects instead of retrying forever", async () => {
  const client = new Client({ dsn });
  statuses = [400];
  client.captureMessage("bad");
  assert.equal(await client.flush(), true);
  assert.equal(received.length, 1);
});

test("beforeSend can edit or drop, and its own errors never reach the application", async () => {
  const client = new Client({ dsn, beforeSend: (e) => {
    if (e.message === "throw") throw new Error("bug in hook");
    return e.message === "drop" ? null : { ...e, message: "edited" };
  } });
  for (const m of ["keep", "drop", "throw"]) client.captureMessage(m);
  await client.flush();
  assert.deepEqual(received.map((e) => e.message), ["edited"]);
});

test("handles thrown values that are not errors", async () => {
  const client = new Client({ dsn });
  const loop: Record<string, unknown> = {};
  loop.self = loop;
  for (const v of ["text", { code: 7 }, undefined, loop]) client.captureException(v);
  await client.flush();
  assert.deepEqual(received.map((e) => e.message), ["text", '{"code":7}', "undefined", "[object Object]"]);
});

test("a crashing Node process reports the crash and still exits with a failure code", async () => {
  const code = `const { init } = await import(${JSON.stringify(new URL("../src/index.ts", import.meta.url).href)});
    init({ dsn: ${JSON.stringify(dsn)} }); Promise.reject(new RangeError("fatal one"));`;
  const exit = await new Promise((resolve) => execFile(process.execPath, ["--input-type=module", "-e", code], (err) => resolve(err?.code ?? 0)));
  assert.equal(exit, 1);
  assert.deepEqual(received.map((e) => [e.type, e.message, e.level]), [["RangeError", "fatal one", "fatal"]]);
});
