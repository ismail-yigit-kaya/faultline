import assert from "node:assert/strict";
import { test } from "node:test";
import { normalizeEvent } from "../src/event.ts";

test("rejects input with nothing to report", () => {
  for (const bad of [null, 1, "x", [], {}, { message: {} }]) assert.equal(normalizeEvent(bad), null);
});

test("strips characters Postgres jsonb cannot store", () => {
  assert.equal(normalizeEvent({ message: "a\0b\ud800" })!.message, "ab\ufffd");
});

test("bounds every field a client controls", () => {
  const e = normalizeEvent({
    message: "x".repeat(1e5), stack: "y".repeat(1e5),
    tags: Object.fromEntries(Array.from({ length: 100 }, (_, i) => [`t${i}`, "v".repeat(1e4)])),
    breadcrumbs: Array.from({ length: 200 }, (_, i) => ({ message: String(i) })),
  })!;
  assert.equal(e.message.length, 2000);
  assert.equal(e.stack.length, 20_000);
  assert.equal(Object.keys(e.tags).length, 30);
  assert.equal(e.tags.t0!.length, 500);
  assert.deepEqual([e.breadcrumbs.length, e.breadcrumbs.at(-1)!.message], [50, "199"]);
});

test("replaces implausible client clocks with the arrival time", () => {
  const now = Date.parse("2026-01-10T12:00:00Z");
  const at = (timestamp: unknown) => normalizeEvent({ message: "m", timestamp }, now)!.timestamp;
  assert.equal(at("2026-01-10T11:00:00Z"), "2026-01-10T11:00:00.000Z");
  for (const bad of ["2031-01-01T00:00:00Z", "1970-01-01T00:00:00Z", "nonsense", 5]) assert.equal(at(bad), "2026-01-10T12:00:00.000Z");
});
