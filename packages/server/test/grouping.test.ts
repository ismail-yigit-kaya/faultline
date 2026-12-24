import assert from "node:assert/strict";
import { test } from "node:test";
import { fingerprint, parseStack, stableFile, stableMessage } from "../src/grouping.ts";

const fp = (stack: string, message = "m", type = "Error") => fingerprint({ type, message }, parseStack(stack));

test("parses V8 stacks, including anonymous, async, file:// and Windows frames", () => {
  const frames = parseStack(`TypeError: x
    at cart (https://a.dev/app.js:1:200)
    at async Promise.all (index 0)
    at async load (file:///srv/app.ts:9:3)
    at C:\\srv\\app.js:4:5
    at new Order (C:\\srv\\order.js:7:1)
    at run (node:internal/task:3:4)`);
  assert.deepEqual(frames.map((f) => [f.fn, f.file, f.line, f.col, f.inApp]), [
    ["cart", "https://a.dev/app.js", 1, 200, true],
    ["load", "file:///srv/app.ts", 9, 3, true],
    ["<anonymous>", "C:\\srv\\app.js", 4, 5, true],
    ["new Order", "C:\\srv\\order.js", 7, 1, true],
    ["run", "node:internal/task", 3, 4, false],
  ]);
});

test("parses Firefox and Safari stacks", () => {
  assert.deepEqual(parseStack("cart@https://a.dev/app.js:1:200\n@https://a.dev/b.js:2:3").map((f) => [f.fn, f.file, f.line]),
    [["cart", "https://a.dev/app.js", 1], ["<anonymous>", "https://a.dev/b.js", 2]]);
});

test("a hostile stack cannot stall the parser", () => {
  const start = performance.now();
  parseStack(Array.from({ length: 20 }, () => "    at " + "(a:1".repeat(240)).join("\n"));
  parseStack(" ".repeat(20_000));
  assert.ok(performance.now() - start < 500);
});

test("groups the same failure across line shifts, hosts, bundle hashes and library changes", () => {
  const a = fp("    at pay (https://a.dev/assets/app-4f9a1c2b7e.js:1:10)\n    at x (https://a.dev/node_modules/r.js:1:1)");
  const b = fp("    at pay (https://b.dev/assets/app-99ab01ffee.js?v=2:8:99)\n    at y (https://b.dev/node_modules/q.js:4:1)");
  assert.equal(a, b);
});

test("separates different functions and different error types", () => {
  const stack = "    at pay (/srv/a.ts:1:1)";
  assert.notEqual(fp(stack), fp("    at refund (/srv/a.ts:1:1)"));
  assert.notEqual(fp(stack), fp(stack, "m", "TypeError"));
});

test("without a stack, groups by message with variable parts removed", () => {
  assert.equal(fp("", "user 41 missing"), fp("", "user 9000 missing"));
  assert.notEqual(fp("", "user 41 missing"), fp("", "order 41 missing"));
  assert.equal(stableMessage("job 0b7c1c1e-8a4e-4c3a-9b1e-1234567890ab at 0xFF"), "job <id> at <hex>");
});

test("file normalisation keeps ordinary names", () => {
  assert.equal(stableFile("https://a.dev/js/checkout-controller.js"), "/js/checkout-controller.js");
  assert.equal(stableFile("https://a.dev/js/app.4f9a1c2b.js"), "/js/app.*.js");
});
