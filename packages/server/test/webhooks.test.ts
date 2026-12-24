import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { isPublicAddress, postWebhook } from "../src/webhooks.ts";

test("classifies internal addresses as private", () => {
  for (const ip of ["127.0.0.1", "10.1.2.3", "172.20.0.1", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "::1", "::", "fd00::1", "fe80::1", "::ffff:127.0.0.1", "::ffff:7f00:1", "64:ff9b::7f00:1", "2002:7f00:1::", "nope"])
    assert.equal(isPublicAddress(ip), false, ip);
  for (const ip of ["1.1.1.1", "172.32.0.1", "2606:4700:4700::1111"]) assert.equal(isPublicAddress(ip), true, ip);
});

test("never connects to an internal service, by address or by name", async () => {
  let hits = 0;
  const server = http.createServer((_q, res) => { hits++; res.end(); });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as AddressInfo;
  try {
    for (const host of ["127.0.0.1", "2130706433", "localhost", "[::ffff:127.0.0.1]"])
      await assert.rejects(postWebhook(`http://${host}:${port}/`, {}, false), /private/, host);
    assert.equal(hits, 0);
    await postWebhook(`http://127.0.0.1:${port}/`, {}, true);
    assert.equal(hits, 1);
  } finally {
    server.close();
  }
});
