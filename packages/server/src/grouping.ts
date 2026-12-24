import { createHash } from "node:crypto";

export interface Frame {
  fn: string;
  file: string;
  line: number;
  col: number;
  inApp: boolean;
  /** Source lines around the frame, present when a source map supplied them. */
  context?: { start: number; lines: string[] };
}

const V8 = /^\s*at (?:(.+?) \()?((?:file:\/\/|https?:\/\/|node:|[a-z]:[\\/]|\/|webpack|\.|[\w@<(]).*?):(\d+):(\d+)\)?$/i;
const GECKO = /^(.*?)@(.+?):(\d+):(\d+)$/;

export const isInApp = (file: string) => !/node_modules|^node:|^internal\/|^(chrome|moz|safari-web)-extension:|^<anonymous>/.test(file);

/** Parses V8 (Chrome, Node) and Gecko/WebKit (Firefox, Safari) stacks. */
export function parseStack(stack: string): Frame[] {
  const frames: Frame[] = [];
  for (const raw of stack.split("\n")) {
    if (frames.length === 50) break;
    // Very long lines are never useful frames, and bounding them bounds regex backtracking.
    if (raw.length > 1000) continue;
    const m = V8.exec(raw) ?? GECKO.exec(raw.trim());
    if (!m) continue;
    const file = m[2]!;
    frames.push({
      fn: (m[1] || "<anonymous>").replace(/^async /, ""),
      file, line: Number(m[3]), col: Number(m[4]), inApp: isInApp(file),
    });
  }
  return frames;
}

/** Removes what changes between deploys: origin, query string and content hashes. */
export function stableFile(file: string): string {
  return file
    .replace(/^(?:https?|file):\/\/[^/]*/, "")
    .replace(/[?#].*$/, "")
    .replaceAll("\\", "/")
    .replace(/([.-])(?=[A-Za-z0-9_-]*\d)[A-Za-z0-9_-]{8,}(?=\.\w+$)/, "$1*");
}

/** Replaces the variable parts of a message so "user 41" and "user 42" match. */
export function stableMessage(message: string): string {
  return message
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, "<id>")
    .replace(/\b0x[0-9a-f]+\b|\b(?=[a-f]*\d)[0-9a-f]{12,}\b/gi, "<hex>")
    .replace(/\d+(?:\.\d+)?/g, "<n>");
}

/**
 * Decides which issue an event belongs to.
 * With a usable stack: error type + the top in-app frames, without line numbers, so an unrelated
 * edit higher up in a file does not split the issue. Otherwise: type + normalised message.
 */
export function fingerprint(event: { type: string; message: string }, frames: Frame[]): string {
  const own = frames.filter((f) => f.inApp).slice(0, 5);
  const parts = own.length
    ? ["stack", event.type, ...own.map((f) => `${f.fn}@${stableFile(f.file)}`)]
    : ["message", event.type, stableMessage(event.message)];
  return createHash("sha256").update(parts.join("\n")).digest("hex").slice(0, 32);
}

export function culprit(frames: Frame[]): string {
  const top = frames.find((f) => f.inApp) ?? frames[0];
  return top ? `${top.fn} in ${stableFile(top.file)}` : "";
}
