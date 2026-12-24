import { randomUUID } from "node:crypto";
import { hashPassword } from "./auth.ts";
import type { Db } from "./db.ts";
import { normalizeEvent } from "./event.ts";

export const DEMO = { email: "demo@faultline.dev", password: "demo-password", key: "demo-public-key" };

const app = "https://shop.example/assets/app-4f9a1c2b7e.js";
const scenarios = [
  { weight: 34, type: "TypeError", message: () => "Cannot read properties of undefined (reading 'price')", level: "error",
    stack: [["cartTotal", app, 1, 48211], ["CartSummary", app, 1, 50127], ["renderWithHooks", "https://shop.example/node_modules/react-dom.js", 1, 9120]],
    crumbs: ["navigation /cart", "click button.add-coupon", "fetch GET /api/cart 200"] },
  { weight: 21, type: "TimeoutError", message: () => `Payment provider did not answer within ${3000 + Math.floor(Math.random() * 900)}ms`, level: "fatal",
    stack: [["chargeCard", "/srv/shop/src/payments/charge.ts", 88, 11], ["checkout", "/srv/shop/src/routes/checkout.ts", 41, 20], ["process.processTicksAndRejections", "node:internal/process/task_queues", 105, 5]],
    crumbs: ["http POST /checkout", "db select order", "http POST payments/charges"] },
  { weight: 14, type: "NetworkError", message: () => "Failed to fetch", level: "error",
    stack: [["loadRecommendations", app, 1, 61002], ["ProductPage", app, 1, 60410]], crumbs: ["navigation /product/1182", "fetch GET /api/recommendations failed"] },
  { weight: 9, type: "ValidationError", message: () => `Coupon ${Math.floor(Math.random() * 9000) + 1000} has expired`, level: "warning", stack: [], crumbs: ["http POST /coupons/apply"] },
  { weight: 5, type: "RangeError", message: () => "Invalid time value", level: "error",
    stack: [["formatDeliveryDate", "/srv/shop/src/shipping/dates.ts", 17, 31], ["buildReceipt", "/srv/shop/src/mail/receipt.ts", 63, 9]], crumbs: ["job send-receipt"] },
] as const;

export async function seedDemo(db: Db): Promise<void> {
  const [user] = await db.query<{ id: string }>("insert into users (email, password_hash) values ($1, $2) returning id", [DEMO.email, await hashPassword(DEMO.password)]);
  const [project] = await db.query<{ id: string }>("insert into projects (owner_id, name, public_key) values ($1, 'Example shop', $2) returning id", [user!.id, DEMO.key]);
  const now = Date.now();
  const events = scenarios.flatMap((s, si) => Array.from({ length: s.weight * 6 }, (_, i) => {
    // Skewed towards the present so the charts show a rise.
    const at = now - Math.random() ** 1.6 * 23 * 3_600_000;
    const message = s.message();
    return normalizeEvent({
      id: randomUUID(), timestamp: new Date(at).toISOString(), type: s.type, message, level: s.level,
      stack: `${s.type}: ${message}\n${s.stack.map(([fn, file, line, col]) => `    at ${fn} (${file}:${line}:${col})`).join("\n")}`,
      release: i % 3 ? "shop@2.4.1" : "shop@2.4.0", environment: i % 7 ? "production" : "staging",
      url: si % 2 ? "" : "https://shop.example/cart", runtime: si % 2 ? "Node.js v24" : "Chrome 148", user: `user-${100 + (i * 37) % 240}`,
      tags: { region: ["eu-west", "us-east", "tr-ist"][i % 3] },
      breadcrumbs: s.crumbs.map((c, n) => ({ timestamp: new Date(at - (s.crumbs.length - n) * 1400).toISOString(), category: c.split(" ")[0], message: c.slice(c.indexOf(" ") + 1) })),
    });
  }));
  await db.query("insert into ingest_queue (project_id, payload) select $1, e from jsonb_array_elements($2::jsonb) e", [project!.id, JSON.stringify(events)]);
}
