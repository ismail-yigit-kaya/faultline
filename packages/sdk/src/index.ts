/** Faultline SDK: one dependency-free file for browsers and Node.js. */

export type Level = "fatal" | "error" | "warning" | "info";
export interface Breadcrumb { timestamp: string; category: string; message: string }
export interface FaultlineEvent {
  id: string;
  timestamp: string;
  level: Level;
  type: string;
  message: string;
  stack: string;
  release?: string;
  environment?: string;
  url?: string;
  runtime: string;
  user?: string;
  tags: Record<string, string>;
  breadcrumbs: Breadcrumb[];
}
export interface Options {
  /** Ingest URL from the project's setup page. */
  dsn: string;
  release?: string;
  environment?: string;
  /** Share of events to send, 0 to 1. Default 1. */
  sampleRate?: number;
  /** Edit an event before it leaves, or return null to drop it. */
  beforeSend?: (event: FaultlineEvent) => FaultlineEvent | null;
  /** Report uncaught errors and record breadcrumbs automatically. Default true. */
  autoCapture?: boolean;
}
export interface CaptureContext { level?: Level; tags?: Record<string, string> }

const MAX_QUEUE = 100;
const MAX_BATCH = 20;
const MAX_CRUMBS = 50;
const MAX_RETRIES = 4;
// A "simple" content type: no CORS preflight, which browsers cannot complete for a beacon from a closing page.
const CONTENT_TYPE = "text/plain";
const isBrowser = typeof window !== "undefined" && typeof document !== "undefined";

export class Client {
  #options: Options;
  #queue: FaultlineEvent[] = [];
  #crumbs: Breadcrumb[] = [];
  #user: string | undefined;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #sending: Promise<void> | undefined;
  #retries = 0;
  // Kept from before instrumentation, so the SDK never records its own requests.
  #fetch = globalThis.fetch.bind(globalThis);

  constructor(options: Options) {
    this.#options = options;
  }

  captureException(error: unknown, context: CaptureContext = {}): void {
    const e = error instanceof Error ? error : undefined;
    this.#capture(e?.name ?? "NonError", e ? e.message : describe(error), e?.stack ?? "", context.level ?? "error", context.tags);
  }

  captureMessage(message: string, context: CaptureContext = {}): void {
    this.#capture("Message", message, "", context.level ?? "info", context.tags);
  }

  addBreadcrumb(category: string, message: string): void {
    this.#crumbs.push({ timestamp: new Date().toISOString(), category, message: message.slice(0, 500) });
    if (this.#crumbs.length > MAX_CRUMBS) this.#crumbs.shift();
  }

  setUser(id: string | undefined): void {
    this.#user = id;
  }

  #capture(type: string, message: string, stack: string, level: Level, tags: Record<string, string> = {}): void {
    // Reporting an error must never cause another one in the host application.
    try {
      if (Math.random() >= (this.#options.sampleRate ?? 1)) return;
      const event: FaultlineEvent = {
        id: uuid(), timestamp: new Date().toISOString(), level, type, message, stack, tags,
        release: this.#options.release, environment: this.#options.environment, user: this.#user,
        url: isBrowser ? location.href.split(/[?#]/)[0] : undefined,
        runtime: isBrowser ? navigator.userAgent : `Node.js ${process.version}`,
        breadcrumbs: [...this.#crumbs],
      };
      const final = this.#options.beforeSend ? this.#options.beforeSend(event) : event;
      if (!final || this.#queue.length >= MAX_QUEUE) return;
      this.#queue.push(final);
      this.#schedule(1000);
    } catch (err) {
      console.warn("faultline: could not capture event", err);
    }
  }

  #schedule(ms: number): void {
    if (this.#timer !== undefined) return;
    this.#timer = setTimeout(() => {
      this.#timer = undefined;
      void this.#drain();
    }, ms);
    // Pending reports should not keep a Node process alive.
    if (typeof this.#timer === "object") (this.#timer as { unref?: () => void }).unref?.();
  }

  #drain(): Promise<void> {
    this.#sending ??= this.#send().finally(() => (this.#sending = undefined));
    return this.#sending;
  }

  async #send(): Promise<void> {
    while (this.#queue.length) {
      const batch = this.#queue.slice(0, MAX_BATCH);
      let status = 0;
      try {
        const res = await this.#fetch(this.#options.dsn, {
          method: "POST", headers: { "content-type": CONTENT_TYPE },
          body: JSON.stringify({ events: batch }), signal: AbortSignal.timeout(10_000),
        });
        status = res.status;
      } catch {
        // Offline or timed out: retried below. Event ids stop the server from counting twice.
      }
      const retryable = status === 0 || status === 429 || status >= 500;
      if (retryable && this.#retries < MAX_RETRIES) {
        this.#schedule(1000 * 2 ** ++this.#retries);
        return;
      }
      this.#retries = 0;
      this.#queue.splice(0, batch.length);
    }
  }

  /** Sends what is queued. Resolves to false if events remain after the timeout. */
  async flush(timeoutMs = 2000): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([this.#drain(), new Promise((r) => (timer = setTimeout(r, timeoutMs)))]);
    clearTimeout(timer);
    return this.#queue.length === 0;
  }

  /** Last chance when a page is being closed: normal requests would be cancelled. */
  flushOnExit(): void {
    while (this.#queue.length) {
      const batch = this.#queue.slice(0, 5);
      const sent = navigator.sendBeacon(this.#options.dsn, new Blob([JSON.stringify({ events: batch })], { type: CONTENT_TYPE }));
      if (!sent) return;
      this.#queue.splice(0, batch.length);
    }
  }
}

function describe(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

/** crypto.randomUUID only exists on secure origins; getRandomValues exists everywhere. */
function uuid(): string {
  const b = crypto.getRandomValues(new Uint8Array(16));
  b[6] = (b[6]! & 0x0f) | 0x40;
  b[8] = (b[8]! & 0x3f) | 0x80;
  const h = Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

function instrumentBrowser(client: Client): void {
  addEventListener("error", (e) => {
    if (e.error !== undefined && e.error !== null) client.captureException(e.error);
    else if (e.message) client.captureException(new Error(e.message));
  });
  addEventListener("unhandledrejection", (e) => client.captureException(e.reason, { tags: { mechanism: "unhandledrejection" } }));
  addEventListener("pagehide", () => client.flushOnExit());
  addEventListener("click", (e) => {
    const el = e.target instanceof Element ? e.target.closest("button, a, [role=button], input") : null;
    // Only the element's shape, never its text or value: those can hold personal data.
    if (el) client.addBreadcrumb("click", el.tagName.toLowerCase() + (el.id ? `#${el.id}` : ""));
  }, true);
  const original = window.fetch;
  window.fetch = async function (this: unknown, ...args: Parameters<typeof fetch>) {
    const [input, init] = args;
    const method = init?.method ?? (input instanceof Request ? input.method : "GET");
    const url = String(input instanceof Request ? input.url : input).split(/[?#]/)[0];
    try {
      const res = await original.apply(window, args);
      client.addBreadcrumb("fetch", `${method} ${url} ${res.status}`);
      return res;
    } catch (err) {
      client.addBreadcrumb("fetch", `${method} ${url} failed`);
      throw err;
    }
  };
}

function instrumentNode(client: Client): void {
  // Unhandled rejections arrive here too. Node's behaviour is kept: print, then exit with a failure code.
  process.on("uncaughtException", async (err) => {
    console.error(err);
    client.captureException(err, { level: "fatal" });
    await client.flush();
    process.exit(1);
  });
}

let current: Client | undefined;

/** Call once, as early as possible. Later calls return the first client. */
export function init(options: Options): Client {
  if (current) return current;
  current = new Client(options);
  if (options.autoCapture ?? true) (isBrowser ? instrumentBrowser : instrumentNode)(current);
  return current;
}
export const captureException = (error: unknown, context?: CaptureContext) => current?.captureException(error, context);
export const captureMessage = (message: string, context?: CaptureContext) => current?.captureMessage(message, context);
export const addBreadcrumb = (category: string, message: string) => current?.addBreadcrumb(category, message);
export const setUser = (id: string | undefined) => current?.setUser(id);
export const flush = (timeoutMs?: number) => current?.flush(timeoutMs) ?? Promise.resolve(true);
