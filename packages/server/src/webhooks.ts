import { lookup as dnsLookup } from "node:dns";
import http from "node:http";
import https from "node:https";
import { BlockList, isIP, type LookupFunction } from "node:net";

const v4 = new BlockList();
for (const [net, bits] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12],
  ["192.0.0.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["224.0.0.0", 3],
] as const) v4.addSubnet(net, bits, "ipv4");
// Only global unicast is reachable over IPv6; this also rejects loopback, ULA, link-local and v4-mapped forms.
const v6Public = new BlockList();
v6Public.addSubnet("2000::", 3, "ipv6");
// 6to4 and NAT64-style prefixes can embed a private IPv4 address.
const v6Tunnel = new BlockList();
v6Tunnel.addSubnet("2002::", 16, "ipv6");
v6Tunnel.addSubnet("2001::", 32, "ipv6");

export function isPublicAddress(ip: string): boolean {
  if (isIP(ip) === 4) return !v4.check(ip, "ipv4");
  if (isIP(ip) === 6) return v6Public.check(ip, "ipv6") && !v6Tunnel.check(ip, "ipv6");
  return false;
}

/** Checked at connect time, so a hostname cannot pass validation and then re-resolve to an internal address. */
const publicLookup: LookupFunction = (hostname, options, callback) => {
  dnsLookup(hostname, { ...options, all: true }, (err, addresses) => {
    if (err) return callback(err, "", 0);
    if (!addresses.length || addresses.some((a) => !isPublicAddress(a.address)))
      return callback(new Error("webhook host resolves to a private address"), "", 0);
    if (options.all) return callback(null, addresses);
    callback(null, addresses[0]!.address, addresses[0]!.family);
  });
};

export function parseWebhookUrl(raw: string): URL | null {
  if (!URL.canParse(raw)) return null;
  const url = new URL(raw);
  return url.protocol === "https:" || url.protocol === "http:" ? url : null;
}

/** Redirects are deliberately not followed: they would sidestep the address check. */
export function postWebhook(rawUrl: string, body: unknown, allowPrivate: boolean): Promise<void> {
  return new Promise((resolve, reject) => {
    const url = parseWebhookUrl(rawUrl);
    if (!url) return reject(new Error("invalid webhook URL"));
    const host = url.hostname.replace(/^\[|\]$/g, "");
    // Literal addresses never reach the lookup function.
    if (!allowPrivate && isIP(host) && !isPublicAddress(host)) return reject(new Error("webhook address is private"));
    const data = JSON.stringify(body);
    const req = (url.protocol === "https:" ? https : http).request(url, {
      method: "POST",
      headers: { "content-type": "application/json", "content-length": Buffer.byteLength(data), "user-agent": "faultline" },
      signal: AbortSignal.timeout(5000),
      ...(allowPrivate ? {} : { lookup: publicLookup }),
    }, (res) => {
      const status = res.statusCode ?? 0;
      res.destroy();
      if (status >= 200 && status < 300) resolve();
      else reject(new Error(`webhook answered ${status}`));
    });
    req.on("error", reject);
    req.end(data);
  });
}
