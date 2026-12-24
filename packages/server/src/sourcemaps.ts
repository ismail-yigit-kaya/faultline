import { SourceMapConsumer, type RawSourceMap } from "source-map-js";
import type { Queryable } from "./db.ts";
import { isInApp, type Frame } from "./grouping.ts";

const CACHE_SIZE = 20;
const CACHE_MS = 60_000;

/** Maps minified frames back to original source using the maps uploaded for a release. */
export class Symbolicator {
  #cache = new Map<string, { consumer: SourceMapConsumer | null; expires: number }>();

  async #load(db: Queryable, projectId: string, release: string, path: string) {
    const key = JSON.stringify([projectId, release, path]);
    const hit = this.#cache.get(key);
    if (hit && hit.expires > Date.now()) return hit.consumer;
    const [row] = await db.query<{ content: string }>(
      `select content from source_maps
       where project_id = $1 and release = $2 and right($3::text, length(filename) + 1) = '/' || filename
       order by length(filename) desc limit 1`,
      [projectId, release, path],
    );
    let consumer: SourceMapConsumer | null = null;
    if (row) {
      try {
        consumer = new SourceMapConsumer(JSON.parse(row.content) as RawSourceMap);
      } catch {
        // A corrupt map must not block the event; frames stay minified.
      }
    }
    this.#cache.delete(key);
    this.#cache.set(key, { consumer, expires: Date.now() + CACHE_MS });
    if (this.#cache.size > CACHE_SIZE) this.#cache.delete(this.#cache.keys().next().value!);
    return consumer;
  }

  async apply(db: Queryable, projectId: string, release: string, frames: Frame[]): Promise<Frame[]> {
    if (!release) return frames;
    const out: Frame[] = [];
    for (const frame of frames) {
      const path = URL.canParse(frame.file) ? new URL(frame.file).pathname : frame.file;
      const consumer = frame.inApp ? await this.#load(db, projectId, release, path) : null;
      // Browsers count columns from 1, source maps from 0.
      const pos = consumer?.originalPositionFor({ line: frame.line, column: Math.max(0, frame.col - 1) });
      if (!consumer || !pos?.source) {
        out.push(frame);
        continue;
      }
      const lines = consumer.sourceContentFor(pos.source, true)?.split("\n");
      const start = Math.max(1, pos.line - 3);
      out.push({
        fn: pos.name ?? frame.fn, file: pos.source, line: pos.line, col: pos.column + 1, inApp: isInApp(pos.source),
        ...(lines && { context: { start, lines: lines.slice(start - 1, pos.line + 3).map((l) => l.slice(0, 300)) } }),
      });
    }
    return out;
  }
}
