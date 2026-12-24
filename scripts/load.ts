/** Sends events as fast as the server accepts them, then waits until the worker has processed all of them. */
import { randomUUID } from "node:crypto";
import { parseArgs } from "node:util";

const { values } = parseArgs({ options: {
  dsn: { type: "string", default: "http://localhost:4000/api/ingest/demo-public-key" },
  events: { type: "string", default: "20000" }, concurrency: { type: "string", default: "16" },
} });
const total = Number(values.events);
const BATCH = 20;
const latencies: number[] = [];
let sent = 0;
let failed = 0;

async function client() {
  while (sent < total) {
    const n = Math.min(BATCH, total - sent);
    sent += n;
    const events = Array.from({ length: n }, () => {
      const kind = Math.floor(Math.random() * 200);
      return { id: randomUUID(), timestamp: new Date().toISOString(), type: "LoadError", message: `Request ${Math.random()} failed`, release: "load@1",
        stack: `LoadError: x\n    at handler${kind} (/srv/app/route.ts:${kind}:7)\n    at dispatch (/srv/app/server.ts:20:3)` };
    });
    const start = performance.now();
    const res = await fetch(values.dsn, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ events }) });
    await res.arrayBuffer();
    latencies.push(performance.now() - start);
    if (res.status !== 202) failed += n;
  }
}
const start = performance.now();
await Promise.all(Array.from({ length: Number(values.concurrency) }, client));
const accepted = performance.now();
const health = new URL("/health", values.dsn);
let queued = Infinity;
while (queued > 0) {
  if (performance.now() - start > 120_000) throw new Error(`queue did not drain, ${queued} left`);
  await new Promise((r) => setTimeout(r, 200));
  ({ queued } = (await (await fetch(health)).json()) as { queued: number });
}
const done = performance.now();
latencies.sort((a, b) => a - b);
const pct = (p: number) => `${latencies[Math.min(latencies.length - 1, Math.floor(latencies.length * p))]!.toFixed(1)} ms`;
console.log({
  events: total, failed,
  acceptedPerSecond: Math.round(total / ((accepted - start) / 1000)),
  processedPerSecond: Math.round(total / ((done - start) / 1000)),
  requestP50: pct(0.5), requestP95: pct(0.95), requestP99: pct(0.99),
});
if (failed) process.exit(1);
