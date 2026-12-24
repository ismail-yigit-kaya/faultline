import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import { SourceMapGenerator } from "source-map-js";
import type { Db } from "../src/db.ts";
import { normalizeEvent } from "../src/event.ts";
import { Worker } from "../src/worker.ts";
import { createProject, testDb } from "./helpers.ts";

let db: Db;
let worker: Worker;
const options = { allowPrivateWebhooks: true, retentionDays: 30 };
before(async () => { db = await testDb(); worker = new Worker(db, options); });
after(() => db.close());

const event = (over: Record<string, unknown> = {}) =>
  normalizeEvent({ id: randomUUID(), type: "Error", message: "boom", stack: "    at pay (/srv/a.ts:1:1)", ...over })!;
const enqueue = (projectId: string, events: unknown[]) =>
  db.query("insert into ingest_queue (project_id, payload) select $1, e from jsonb_array_elements($2::jsonb) e", [projectId, JSON.stringify(events)]);
const issues = (projectId: string) =>
  db.query<{ id: string; event_count: number; status: string; type: string }>("select * from issues where project_id = $1 order by type", [projectId]);
const drain = async (w = worker) => { while (await w.processEvents()); };

test("groups a batch into issues with correct counts", async () => {
  const p = await createProject(db);
  await enqueue(p.id, [event(), event(), event({ type: "TypeError" })]);
  await drain();
  assert.deepEqual((await issues(p.id)).map((i) => [i.type, i.event_count]), [["Error", 2], ["TypeError", 1]]);
  const [h] = await db.query<{ n: number }>("select sum(count)::bigint as n from issue_hourly h join issues i on i.id = h.issue_id where project_id = $1", [p.id]);
  assert.equal(h!.n, 3);
});

test("counts a redelivered event once, in the same batch or later", async () => {
  const p = await createProject(db);
  const e = event();
  await enqueue(p.id, [e, e]);
  await drain();
  await enqueue(p.id, [e]);
  await drain();
  assert.equal((await issues(p.id))[0]!.event_count, 1);
});

test("a redelivery does not reopen a resolved issue, a new event does and alerts once", async () => {
  const p = await createProject(db, "http://127.0.0.1:1/");
  const e = event();
  await enqueue(p.id, [e]);
  await drain();
  await db.query("update issues set status = 'resolved' where project_id = $1", [p.id]);
  await enqueue(p.id, [e]);
  await drain();
  assert.equal((await issues(p.id))[0]!.status, "resolved");
  await enqueue(p.id, [event(), event()]);
  await drain();
  assert.equal((await issues(p.id))[0]!.status, "unresolved");
  const kinds = await db.query<{ kind: string }>("select kind from notifications where project_id = $1 order by id", [p.id]);
  assert.deepEqual(kinds.map((k) => k.kind), ["new_issue", "regression"]);
  await db.query("delete from notifications");
});

test("ignored issues keep counting but stay ignored", async () => {
  const p = await createProject(db);
  await enqueue(p.id, [event()]);
  await drain();
  await db.query("update issues set status = 'ignored' where project_id = $1", [p.id]);
  await enqueue(p.id, [event()]);
  await drain();
  const [i] = await issues(p.id);
  assert.deepEqual([i!.status, i!.event_count], ["ignored", 2]);
});

test("one malformed job does not block the rest of its batch", async () => {
  const p = await createProject(db);
  await enqueue(p.id, [event(), { broken: true }, event()]);
  await drain();
  assert.equal((await issues(p.id))[0]!.event_count, 2);
  const left = await db.query<{ attempts: number; last_error: string }>("select * from ingest_queue where project_id = $1", [p.id]);
  assert.equal(left.length, 1);
  assert.ok(left[0]!.last_error);
  await db.query("delete from ingest_queue");
});

test("parallel workers share a queue without losing or double-counting events", async () => {
  const p = await createProject(db);
  await enqueue(p.id, Array.from({ length: 3000 }, (_, i) => event({ type: `E${i % 7}` })));
  await Promise.all(Array.from({ length: 4 }, () => drain(new Worker(db, options))));
  const rows = await issues(p.id);
  assert.equal(rows.length, 7);
  assert.equal(rows.reduce((n, r) => n + r.event_count, 0), 3000);
  assert.equal((await db.query("select 1 from ingest_queue")).length, 0);
});

test("source maps turn minified frames into original code before grouping", async () => {
  const p = await createProject(db);
  const map = new SourceMapGenerator({ file: "app.js" });
  map.addMapping({ generated: { line: 1, column: 99 }, original: { line: 2, column: 2 }, source: "src/cart.ts", name: "cartTotal" });
  map.setSourceContent("src/cart.ts", "function cartTotal() {\n  throw new Error();\n}");
  await db.query("insert into source_maps (project_id, release, filename, content) values ($1, 'r1', 'assets/app.js', $2)", [p.id, map.toString()]);
  await enqueue(p.id, [event({ release: "r1", stack: "    at a (https://x.dev/static/assets/app.js:1:100)" })]);
  await drain();
  const [row] = await db.query<{ culprit: string; payload: { frames: unknown[] } }>(
    "select i.culprit, e.payload from issues i join events e on e.issue_id = i.id where i.project_id = $1", [p.id]);
  assert.equal(row!.culprit, "cartTotal in src/cart.ts");
  assert.deepEqual(row!.payload.frames[0], { fn: "cartTotal", file: "src/cart.ts", line: 2, col: 3, inApp: true,
    context: { start: 1, lines: ["function cartTotal() {", "  throw new Error();", "}"] } });
});

test("webhooks are retried after a failure and then removed", async () => {
  const bodies: { kind: string; issue: { type: string } }[] = [];
  let status = 500;
  const server = http.createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    bodies.push(JSON.parse(raw));
    res.writeHead(status).end();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  try {
    const p = await createProject(db, `http://127.0.0.1:${(server.address() as AddressInfo).port}/hook`);
    await enqueue(p.id, [event()]);
    await drain();
    assert.equal(await worker.deliverNotifications(), 1);
    assert.equal(await worker.deliverNotifications(), 0, "backs off before retrying");
    status = 204;
    await db.query("update notifications set run_after = now()");
    assert.equal(await worker.deliverNotifications(), 1);
    assert.deepEqual(bodies.map((b) => [b.kind, b.issue.type]), [["new_issue", "Error"], ["new_issue", "Error"]]);
    assert.equal((await db.query("select 1 from notifications")).length, 0);
  } finally {
    server.close();
  }
});

test("retention removes old events and keeps the issue", async () => {
  const p = await createProject(db);
  await enqueue(p.id, [event()]);
  await drain();
  await db.query("update events set occurred_at = now() - interval '31 days' where project_id = $1", [p.id]);
  await worker.purge();
  assert.equal((await db.query("select 1 from events where project_id = $1", [p.id])).length, 0);
  assert.equal((await issues(p.id)).length, 1);
});
