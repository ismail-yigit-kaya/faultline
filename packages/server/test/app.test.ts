import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import type { FastifyInstance } from "fastify";
import { buildApp, type AppConfig } from "../src/app.ts";
import type { Db } from "../src/db.ts";
import { Worker } from "../src/worker.ts";
import { testDb } from "./helpers.ts";

const config: AppConfig = { demo: false, allowRegistration: true, cookieSecure: false, trustProxy: false, ingestRequestsPerMinute: 1000 };
let db: Db;
let app: FastifyInstance;
let worker: Worker;
before(async () => {
  db = await testDb();
  app = await buildApp(db, config);
  worker = new Worker(db, { allowPrivateWebhooks: false, retentionDays: 30 });
});
after(async () => { await app.close(); await db.close(); });

type Method = "GET" | "POST" | "PATCH";
async function call(session: string, method: Method, url: string, payload?: object) {
  const res = await app.inject({ method, url, cookies: { session }, ...(payload && { payload }) });
  return { status: res.statusCode, body: res.json(), session: res.cookies.find((c) => c.name === "session")?.value ?? "" };
}
const register = async (email: string) => (await call("", "POST", "/api/auth/register", { email, password: "long-enough-pw" })).session;
const ingest = (key: string, events: unknown[]) => app.inject({ method: "POST", url: `/api/ingest/${key}`, payload: { events } });

test("an event travels from ingestion to the dashboard", async () => {
  const s = await register("flow@test.dev");
  const project = (await call(s, "POST", "/api/projects", { name: "Shop" })).body;
  const res = await ingest(project.publicKey, [{ type: "TypeError", message: "x is undefined", stack: "    at pay (/srv/a.ts:1:1)" }, {}]);
  assert.deepEqual([res.statusCode, res.json(), res.headers["access-control-allow-origin"]], [202, { accepted: 1 }, "*"]);
  await worker.processEvents();

  const list = (await call(s, "GET", `/api/projects/${project.id}/issues?q=undefined`)).body;
  assert.equal(list.issues.length, 1);
  const [issue] = list.issues;
  assert.deepEqual([issue.type, issue.count, issue.culprit, issue.hourly[0][1]], ["TypeError", 1, "pay in /srv/a.ts", 1]);
  const stats = (await call(s, "GET", `/api/projects/${project.id}/stats`)).body;
  assert.deepEqual([stats.unresolved, stats.fresh, stats.hourly[0][1]], [1, 1, 1]);
  assert.equal((await call(s, "GET", `/api/issues/${issue.id}`)).body.events[0].frames[0].fn, "pay");

  assert.equal((await call(s, "PATCH", `/api/issues/${issue.id}`, { status: "resolved" })).body.status, "resolved");
  assert.equal((await call(s, "GET", `/api/projects/${project.id}/issues`)).body.issues.length, 0);
  assert.equal((await call(s, "PATCH", `/api/issues/${issue.id}`, { status: "gone" })).status, 400);
});

test("search treats % and _ literally", async () => {
  const s = await register("search@test.dev");
  const project = (await call(s, "POST", "/api/projects", { name: "P" })).body;
  await ingest(project.publicKey, [{ message: "disk at 90% full" }, { message: "plain" }]);
  await worker.processEvents();
  assert.equal((await call(s, "GET", `/api/projects/${project.id}/issues?q=%25`)).body.issues.length, 1);
});

test("one user cannot read or change another user's data", async () => {
  const alice = await register("alice@test.dev");
  const mallory = await register("mallory@test.dev");
  const project = (await call(alice, "POST", "/api/projects", { name: "Private" })).body;
  await ingest(project.publicKey, [{ message: "secret" }]);
  await worker.processEvents();
  const issue = (await call(alice, "GET", `/api/projects/${project.id}/issues`)).body.issues[0];
  const attempts: [Method, string, object?][] = [
    ["GET", `/api/projects/${project.id}/issues`], ["GET", `/api/projects/${project.id}/stats`],
    ["PATCH", `/api/projects/${project.id}`, { webhookUrl: "https://evil.example" }], ["POST", `/api/projects/${project.id}/upload-token`],
    ["GET", `/api/issues/${issue.id}`], ["PATCH", `/api/issues/${issue.id}`, { status: "ignored" }],
  ];
  for (const [method, url, payload] of attempts) {
    assert.equal((await call(mallory, method, url, payload)).status, 404, `${method} ${url}`);
    assert.equal((await call("", method, url, payload)).status, 401, `${method} ${url} signed out`);
  }
  assert.deepEqual((await call(mallory, "GET", "/api/projects")).body, []);
  assert.equal((await call(alice, "GET", `/api/issues/${issue.id}`)).body.issue.status, "unresolved");
});

test("sign-in, sign-out and account rules", async () => {
  const s = await register("Auth@Test.dev");
  assert.equal((await call(s, "GET", "/api/me")).body.email, "auth@test.dev");
  assert.equal((await call("", "POST", "/api/auth/register", { email: "auth@test.dev", password: "long-enough-pw" })).status, 409);
  assert.equal((await call("", "POST", "/api/auth/register", { email: "b@test.dev", password: "short" })).status, 400);
  assert.equal((await call("", "POST", "/api/auth/login", { email: "auth@test.dev", password: "wrong" })).status, 401);
  assert.equal((await call("", "POST", "/api/auth/login", { email: "nobody@test.dev", password: "wrong" })).status, 401);
  const again = await call("", "POST", "/api/auth/login", { email: "auth@test.dev", password: "long-enough-pw" });
  assert.equal(again.status, 200);
  await call(s, "POST", "/api/auth/logout");
  assert.equal((await call(s, "GET", "/api/me")).status, 401);
  assert.equal((await call(again.session, "GET", "/api/me")).status, 200);
});

test("ingestion rejects unknown keys, bad shapes and oversized batches", async () => {
  assert.equal((await ingest("unknown", [{ message: "x" }])).statusCode, 404);
  assert.equal((await ingest("unknown", [])).statusCode, 400);
  assert.equal((await ingest("unknown", [1, null])).statusCode, 400);
  assert.equal((await ingest("unknown", Array(101).fill({ message: "x" }))).statusCode, 413);
});

test("ingestion accepts JSON sent as text/plain, as a closing page does", async () => {
  const s = await register("beacon@test.dev");
  const project = (await call(s, "POST", "/api/projects", { name: "Beacon" })).body;
  const send = async (payload: string) => (await app.inject({
    method: "POST", url: `/api/ingest/${project.publicKey}`, headers: { "content-type": "text/plain" }, payload,
  })).statusCode;
  assert.equal(await send(JSON.stringify({ events: [{ message: "x" }] })), 202);
  assert.equal(await send("{nope"), 400);
});

test("ingestion is rate limited per project key", async () => {
  const limited = await buildApp(db, { ...config, ingestRequestsPerMinute: 2 });
  const send = (key: string) => limited.inject({ method: "POST", url: `/api/ingest/${key}`, payload: { events: [{ message: "x" }] } });
  try {
    await send("a"); await send("a");
    const third = await send("a");
    assert.deepEqual([third.statusCode, third.headers["access-control-allow-origin"]], [429, "*"]);
    assert.equal((await send("b")).statusCode, 404);
  } finally {
    await limited.close();
  }
});

test("source map upload needs the project's current token", async () => {
  const s = await register("maps@test.dev");
  const project = (await call(s, "POST", "/api/projects", { name: "Maps" })).body;
  const upload = async (token: string) => (await app.inject({
    method: "POST", url: `/api/projects/${project.id}/sourcemaps`, headers: { authorization: `Bearer ${token}` },
    payload: { release: "r", filename: "app.js", map: { version: 3, sources: [], names: [], mappings: "" } },
  })).statusCode;
  const { token } = (await call(s, "POST", `/api/projects/${project.id}/upload-token`)).body;
  assert.equal(await upload(token), 201);
  assert.equal(await upload("guess"), 401);
  await call(s, "POST", `/api/projects/${project.id}/upload-token`);
  assert.equal(await upload(token), 401);
});
