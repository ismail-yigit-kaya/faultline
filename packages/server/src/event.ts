import { randomUUID } from "node:crypto";

export const LEVELS = ["fatal", "error", "warning", "info"] as const;
export type Level = (typeof LEVELS)[number];

export interface Breadcrumb { timestamp: string; category: string; message: string }
export interface EventPayload {
  id: string;
  timestamp: string;
  level: Level;
  type: string;
  message: string;
  stack: string;
  release: string;
  environment: string;
  url: string;
  runtime: string;
  user: string;
  tags: Record<string, string>;
  breadcrumbs: Breadcrumb[];
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isUuid = (v: unknown): v is string => typeof v === "string" && UUID.test(v);
export const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Postgres jsonb rejects NUL and lone surrogates, so one odd string would otherwise poison a batch. */
export const text = (v: unknown, max: number): string =>
  typeof v === "string" || typeof v === "number" || typeof v === "boolean"
    ? String(v).slice(0, max).replaceAll("\0", "").toWellFormed()
    : "";

/** Client clocks are unreliable: anything implausible is stamped with the arrival time. */
function timestamp(v: unknown, now: number): string {
  const t = typeof v === "string" ? Date.parse(v) : NaN;
  const plausible = t <= now + 60_000 && t >= now - 7 * 86_400_000;
  return new Date(plausible ? Math.min(t, now) : now).toISOString();
}

/** Turns untrusted client input into a bounded event, or returns null when there is nothing to report. */
export function normalizeEvent(input: unknown, now = Date.now()): EventPayload | null {
  if (!isObject(input)) return null;
  const message = text(input.message, 2000);
  const type = text(input.type, 200);
  if (!message && !type) return null;
  const tags = isObject(input.tags) ? Object.entries(input.tags).slice(0, 30) : [];
  const crumbs = Array.isArray(input.breadcrumbs) ? input.breadcrumbs.slice(-50).filter(isObject) : [];
  return {
    id: isUuid(input.id) ? input.id.toLowerCase() : randomUUID(),
    timestamp: timestamp(input.timestamp, now),
    level: LEVELS.find((l) => l === input.level) ?? "error",
    type: type || "Error",
    message,
    stack: text(input.stack, 20_000),
    release: text(input.release, 200),
    environment: text(input.environment, 100) || "production",
    url: text(input.url, 2000),
    runtime: text(input.runtime, 300),
    user: text(input.user, 200),
    tags: Object.fromEntries(tags.map(([k, v]) => [text(k, 100), text(v, 500)])),
    breadcrumbs: crumbs.map((c) => ({
      timestamp: timestamp(c.timestamp, now),
      category: text(c.category, 100),
      message: text(c.message, 500),
    })),
  };
}
