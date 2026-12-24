const env = process.env;
const int = (name: string, fallback: number) => {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) throw new Error(`${name} must be a non-negative integer, got "${raw}"`);
  return n;
};
const flag = (name: string, fallback: boolean) => (env[name] ? env[name] === "true" : fallback);

export interface Config {
  port: number;
  host: string;
  databaseUrl: string | undefined;
  role: "all" | "api" | "worker";
  demo: boolean;
  allowRegistration: boolean;
  cookieSecure: boolean;
  trustProxy: boolean;
  allowPrivateWebhooks: boolean;
  ingestRequestsPerMinute: number;
  retentionDays: number;
}

export function loadConfig(argv: string[] = []): Config {
  const demo = argv.includes("--demo");
  const role = env.ROLE ?? "all";
  if (role !== "all" && role !== "api" && role !== "worker") throw new Error(`ROLE must be all, api or worker, got "${role}"`);
  if (!demo && !env.DATABASE_URL) throw new Error("DATABASE_URL is required (or run with --demo)");
  return {
    port: int("PORT", 4000),
    // The demo has a well-known password, so it only listens locally.
    host: env.HOST ?? (demo ? "127.0.0.1" : "0.0.0.0"),
    databaseUrl: demo ? undefined : env.DATABASE_URL,
    role: demo ? "all" : role,
    demo,
    allowRegistration: flag("ALLOW_REGISTRATION", true),
    cookieSecure: flag("COOKIE_SECURE", false),
    trustProxy: flag("TRUST_PROXY", false),
    allowPrivateWebhooks: flag("ALLOW_PRIVATE_WEBHOOKS", false),
    ingestRequestsPerMinute: int("INGEST_REQUESTS_PER_MINUTE", 6000),
    retentionDays: int("RETENTION_DAYS", 30),
  };
}
