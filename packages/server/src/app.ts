import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import cookie from "@fastify/cookie";
import rateLimit from "@fastify/rate-limit";
import fastifyStatic from "@fastify/static";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import { hashPassword, hashToken, newToken, verifyPassword } from "./auth.ts";
import type { Config } from "./config.ts";
import type { Db } from "./db.ts";
import { isObject, isUuid, normalizeEvent, text } from "./event.ts";
import { parseWebhookUrl } from "./webhooks.ts";

declare module "fastify" {
  interface FastifyRequest { userId: string }
}

const SESSION_DAYS = 30;
const PAGE = 50;
const MAX_BATCH = 100;
const webDist = fileURLToPath(new URL("../../web/dist", import.meta.url));
const sdkDist = fileURLToPath(new URL("../../sdk/dist", import.meta.url));

class HttpError extends Error {
  statusCode: number;
  constructor(statusCode: number, message: string) {
    super(message);
    this.statusCode = statusCode;
  }
}
const body = (req: FastifyRequest) => (isObject(req.body) ? req.body : {});
const param = (req: FastifyRequest, name: string) => (req.params as Record<string, string>)[name]!;

const PROJECT = `id, name, public_key as "publicKey", webhook_url as "webhookUrl"`;
const ISSUE = `i.id, i.project_id as "projectId", i.type, i.message, i.culprit, i.level, i.status,
  i.event_count as "count", i.first_seen as "firstSeen", i.last_seen as "lastSeen"`;

export type AppConfig = Pick<Config, "demo" | "allowRegistration" | "cookieSecure" | "trustProxy" | "ingestRequestsPerMinute">;

export async function buildApp(db: Db, config: AppConfig): Promise<FastifyInstance> {
  const app = Fastify({ trustProxy: config.trustProxy, bodyLimit: 1_048_576 });
  await app.register(cookie);
  await app.register(rateLimit, { global: false });
  app.decorateRequest("userId", "");

  app.setErrorHandler((err: Error & { statusCode?: number }, _req, reply) => {
    const status = err.statusCode ?? 500;
    if (status >= 500) console.error(err);
    reply.code(status).send({ error: status >= 500 ? "Internal error" : err.message });
  });

  app.get("/health", async () => {
    const [row] = await db.query<{ queued: number; dead: number }>(
      `select count(*) filter (where attempts < 5) as queued, count(*) filter (where attempts >= 5) as dead from ingest_queue`,
    );
    return { ok: true, ...row };
  });

  // ---- Ingestion: public, cross-origin, does as little as possible before answering ----

  app.register(async (ingest) => {
    ingest.addHook("onRequest", async (_req, reply) => {
      reply.header("access-control-allow-origin", "*").header("access-control-allow-headers", "content-type");
    });
    // The SDK sends JSON as text/plain to avoid a CORS preflight.
    ingest.removeContentTypeParser("text/plain");
    ingest.addContentTypeParser("text/plain", { parseAs: "string" }, (_req, raw, done) => {
      try {
        done(null, JSON.parse(raw as string));
      } catch {
        done(new HttpError(400, "body is not valid JSON"));
      }
    });
    ingest.options("/api/ingest/:key", async (_req, reply) => reply.header("access-control-max-age", "86400").code(204).send());
    ingest.post("/api/ingest/:key", {
      config: {
        rateLimit: {
          max: config.ingestRequestsPerMinute, timeWindow: "1 minute",
          keyGenerator: (req: FastifyRequest) => `ingest:${param(req, "key")}`,
        },
      },
    }, async (req, reply) => {
      const { events } = body(req);
      if (!Array.isArray(events) || !events.length) throw new HttpError(400, "events must be a non-empty array");
      if (events.length > MAX_BATCH) throw new HttpError(413, `at most ${MAX_BATCH} events per request`);
      const accepted = events.map((e) => normalizeEvent(e)).filter((e) => e !== null);
      if (!accepted.length) throw new HttpError(400, "no valid events");
      const rows = await db.query(
        `insert into ingest_queue (project_id, payload)
         select p.id, e from projects p, jsonb_array_elements($2::jsonb) e where p.public_key = $1 returning id`,
        [param(req, "key"), JSON.stringify(accepted)],
      );
      if (!rows.length) throw new HttpError(404, "unknown project key");
      return reply.code(202).send({ accepted: accepted.length });
    });
  });

  // ---- Accounts ----

  async function startSession(reply: FastifyReply, userId: string) {
    const token = newToken();
    await db.query("insert into sessions (token_hash, user_id, expires_at) values ($1, $2, now() + make_interval(days => $3))",
      [hashToken(token), userId, SESSION_DAYS]);
    // SameSite=Lax keeps other sites from sending authenticated writes.
    reply.setCookie("session", token, {
      path: "/", httpOnly: true, sameSite: "lax", secure: config.cookieSecure, maxAge: SESSION_DAYS * 86_400,
    });
  }
  const credentials = (req: FastifyRequest) => {
    const { email, password } = body(req);
    if (typeof email !== "string" || typeof password !== "string" || email.length > 254 || password.length > 200)
      throw new HttpError(400, "Email and password are required");
    return { email: email.trim().toLowerCase(), password };
  };
  const authLimit = { config: { rateLimit: { max: 20, timeWindow: "1 minute" } } };

  app.get("/api/config", async () => ({ demo: config.demo, allowRegistration: config.allowRegistration }));

  app.post("/api/auth/register", authLimit, async (req, reply) => {
    if (!config.allowRegistration) throw new HttpError(403, "Registration is closed on this server");
    const { email, password } = credentials(req);
    if (!/^[^\s@]+@[^\s@]+$/.test(email)) throw new HttpError(400, "Enter a valid email address");
    if (password.length < 10) throw new HttpError(400, "Use a password of at least 10 characters");
    const [user] = await db.query<{ id: string }>(
      "insert into users (email, password_hash) values ($1, $2) on conflict do nothing returning id", [email, await hashPassword(password)]);
    if (!user) throw new HttpError(409, "That email already has an account");
    await startSession(reply, user.id);
    return { email };
  });

  app.post("/api/auth/login", authLimit, async (req, reply) => {
    const { email, password } = credentials(req);
    const [user] = await db.query<{ id: string; password_hash: string }>("select id, password_hash from users where email = $1", [email]);
    if (!(await verifyPassword(password, user?.password_hash))) throw new HttpError(401, "Wrong email or password");
    await startSession(reply, user!.id);
    return { email };
  });

  app.post("/api/auth/logout", async (req, reply) => {
    await db.query("delete from sessions where token_hash = $1", [hashToken(req.cookies.session ?? "")]);
    reply.clearCookie("session", { path: "/" });
    return { ok: true };
  });

  // ---- Source map upload: called from CI with a per-project token ----

  app.post("/api/projects/:id/sourcemaps", { bodyLimit: 20 * 1_048_576, ...authLimit }, async (req, reply) => {
    const token = /^Bearer (.+)$/.exec(req.headers.authorization ?? "")?.[1];
    const id = param(req, "id");
    const [project] = token && isUuid(id)
      ? await db.query("select id from projects where id = $1 and upload_token_hash = $2", [id, hashToken(token)])
      : [];
    if (!project) throw new HttpError(401, "Invalid upload token");
    const { map } = body(req);
    const release = text(body(req).release, 200);
    const filename = text(body(req).filename, 500).replace(/^\/+/, "");
    if (!release || !filename || !isObject(map) || typeof map.mappings !== "string")
      throw new HttpError(400, "release, filename and map are required");
    await db.query(
      `insert into source_maps (project_id, release, filename, content) values ($1, $2, $3, $4)
       on conflict (project_id, release, filename) do update set content = excluded.content, created_at = now()`,
      [id, release, filename, JSON.stringify(map)]);
    return reply.code(201).send({ ok: true });
  });

  // ---- Dashboard: every query is scoped to the signed-in owner ----

  app.register(async (dash) => {
    dash.addHook("preHandler", async (req) => {
      const [session] = await db.query<{ user_id: string }>(
        "select user_id from sessions where token_hash = $1 and expires_at > now()", [hashToken(req.cookies.session ?? "")]);
      if (!session) throw new HttpError(401, "Sign in to continue");
      req.userId = session.user_id;
      // Another user's id and a malformed id both look like "not found".
      const { id } = req.params as { id?: string };
      if (id !== undefined && !isUuid(id)) throw new HttpError(404, "Not found");
    });
    const ownProject = async (req: FastifyRequest) => {
      const [project] = await db.query<{ id: string }>(
        `select ${PROJECT} from projects where id = $1 and owner_id = $2`, [param(req, "id"), req.userId]);
      if (!project) throw new HttpError(404, "Not found");
      return project;
    };
    const projectName = (v: unknown) => {
      const name = text(v, 80).trim();
      if (!name) throw new HttpError(400, "Name the project");
      return name;
    };

    dash.get("/api/me", async (req) => (await db.query("select email from users where id = $1", [req.userId]))[0]);

    dash.get("/api/projects", (req) =>
      db.query(`select ${PROJECT} from projects where owner_id = $1 order by created_at`, [req.userId]));

    dash.post("/api/projects", async (req, reply) => {
      const [project] = await db.query(
        `insert into projects (owner_id, name, public_key) values ($1, $2, $3) returning ${PROJECT}`,
        [req.userId, projectName(body(req).name), newToken().slice(0, 24)]);
      return reply.code(201).send(project);
    });

    dash.patch("/api/projects/:id", async (req) => {
      await ownProject(req);
      const { webhookUrl } = body(req);
      const url = typeof webhookUrl === "string" ? webhookUrl.trim() : "";
      if (url && (url.length > 2000 || !parseWebhookUrl(url))) throw new HttpError(400, "Enter a full http(s) webhook URL");
      const [project] = await db.query(`update projects set webhook_url = $2 where id = $1 returning ${PROJECT}`, [param(req, "id"), url || null]);
      return project;
    });

    dash.post("/api/projects/:id/upload-token", async (req) => {
      await ownProject(req);
      const token = newToken();
      await db.query("update projects set upload_token_hash = $2 where id = $1", [param(req, "id"), hashToken(token)]);
      return { token };
    });

    dash.get("/api/projects/:id/issues", async (req) => {
      const project = await ownProject(req);
      const query = req.query as Record<string, unknown>;
      const status = ["unresolved", "resolved", "ignored"].includes(query.status as string) ? query.status : "unresolved";
      const order = query.sort === "count" ? "i.event_count desc, i.id" : "i.last_seen desc, i.id";
      const search = text(query.q, 200).replace(/[\\%_]/g, "\\$&");
      const offset = Math.min(Math.max(Math.trunc(Number(query.offset)) || 0, 0), 10_000);
      const rows = await db.query(
        `select ${ISSUE}, coalesce((
           select jsonb_agg(jsonb_build_array(extract(epoch from h.bucket)::bigint * 1000, h.count))
           from issue_hourly h where h.issue_id = i.id and h.bucket > now() - interval '24 hours'), '[]') as hourly
         from issues i
         where i.project_id = $1 and i.status = $2
           and ($3 = '' or i.type || ' ' || i.message || ' ' || i.culprit ilike '%' || $3 || '%')
         order by ${order} limit ${PAGE + 1} offset $4`,
        [project.id, status, search, offset]);
      return { issues: rows.slice(0, PAGE), hasMore: rows.length > PAGE };
    });

    dash.get("/api/projects/:id/stats", async (req) => {
      const project = await ownProject(req);
      const [counts] = await db.query<{ unresolved: number; fresh: number }>(
        `select count(*) filter (where status = 'unresolved') as unresolved,
                count(*) filter (where first_seen > now() - interval '24 hours') as fresh
         from issues where project_id = $1`, [project.id]);
      const hourly = await db.query<{ t: number; n: number }>(
        `select extract(epoch from h.bucket)::bigint * 1000 as t, sum(h.count)::bigint as n
         from issue_hourly h join issues i on i.id = h.issue_id
         where i.project_id = $1 and h.bucket > now() - interval '24 hours' group by h.bucket`, [project.id]);
      return { ...counts, hourly: hourly.map((h) => [h.t, h.n]) };
    });

    dash.get("/api/issues/:id", async (req) => {
      const [issue] = await db.query(
        `select ${ISSUE} from issues i join projects p on p.id = i.project_id where i.id = $1 and p.owner_id = $2`,
        [param(req, "id"), req.userId]);
      if (!issue) throw new HttpError(404, "Not found");
      const events = await db.query<{ payload: unknown }>(
        "select payload from events where issue_id = $1 order by occurred_at desc, id limit 20", [param(req, "id")]);
      return { issue, events: events.map((e) => e.payload) };
    });

    dash.patch("/api/issues/:id", async (req) => {
      const { status } = body(req);
      if (status !== "unresolved" && status !== "resolved" && status !== "ignored") throw new HttpError(400, "Unknown status");
      const [issue] = await db.query(
        `update issues i set status = $3 from projects p
         where i.id = $1 and p.id = i.project_id and p.owner_id = $2 returning ${ISSUE}`,
        [param(req, "id"), req.userId, status]);
      if (!issue) throw new HttpError(404, "Not found");
      return issue;
    });
  });

  // ---- Built SDK and dashboard ----

  if (existsSync(sdkDist)) {
    app.get("/sdk.js", (_req, reply) =>
      reply.header("access-control-allow-origin", "*").sendFile("index.js", sdkDist));
  }
  if (existsSync(webDist)) {
    await app.register(fastifyStatic, { root: webDist });
  } else {
    await app.register(fastifyStatic, { root: sdkDist, serve: false });
  }
  return app;
}
