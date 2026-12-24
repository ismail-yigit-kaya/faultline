import type { Db, Queryable } from "./db.ts";
import type { EventPayload } from "./event.ts";
import { culprit, fingerprint, parseStack, type Frame } from "./grouping.ts";
import { Symbolicator } from "./sourcemaps.ts";
import { postWebhook } from "./webhooks.ts";

const MAX_ATTEMPTS = 5; // Matches the partial index on ingest_queue.
const BATCH = 500;

interface Job { id: number; project_id: string; payload: EventPayload; attempts: number }
interface Prepared { job: Job; frames: Frame[]; fingerprint: string }
export interface WorkerOptions { allowPrivateWebhooks: boolean; retentionDays: number }

export class Worker {
  #db: Db;
  #options: WorkerOptions;
  #symbolicator = new Symbolicator();
  #stop = new AbortController();
  #loops: Promise<void>[] = [];

  constructor(db: Db, options: WorkerOptions) {
    this.#db = db;
    this.#options = options;
  }

  start(): void {
    this.#loops = [
      this.#loop("ingest", 250, () => this.processEvents()),
      this.#loop("webhooks", 1000, () => this.deliverNotifications()),
      this.#loop("retention", 3_600_000, async () => (await this.purge(), 0)),
    ];
  }

  async stop(): Promise<void> {
    this.#stop.abort();
    await Promise.all(this.#loops);
  }

  /** Repeats immediately while there is work and sleeps when idle. */
  async #loop(name: string, idleMs: number, step: () => Promise<number>): Promise<void> {
    while (!this.#stop.signal.aborted) {
      let done = 0;
      try {
        done = await step();
      } catch (err) {
        console.error(`${name} loop:`, err);
      }
      if (done === 0) await this.#sleep(idleMs);
    }
  }

  #sleep(ms: number): Promise<void> {
    const { signal } = this.#stop;
    return new Promise((resolve) => {
      if (signal.aborted) return resolve();
      const finish = () => { clearTimeout(timer); signal.removeEventListener("abort", finish); resolve(); };
      const timer = setTimeout(finish, ms);
      signal.addEventListener("abort", finish);
    });
  }

  /**
   * Takes a lease on a batch. SKIP LOCKED lets several workers share the queue; if a worker dies, its
   * lease expires and the rows run again, which is safe because event ids are unique.
   */
  async processEvents(): Promise<number> {
    const jobs = await this.#db.query<Job>(
      `with next as materialized (
         select id from ingest_queue where attempts < ${MAX_ATTEMPTS} and run_after <= now()
         order by id limit ${BATCH} for update skip locked)
       update ingest_queue q set attempts = attempts + 1, run_after = now() + interval '60 seconds'
       from next where q.id = next.id
       returning q.id, q.project_id, q.payload, q.attempts`,
    );
    if (!jobs.length) return 0;
    try {
      await this.#store(jobs);
    } catch {
      // One bad event must not hold back the rest: retry individually and back off the failures.
      for (const job of jobs) {
        try {
          await this.#store([job]);
        } catch (err) {
          await this.#db.query(
            "update ingest_queue set last_error = $2, run_after = now() + make_interval(secs => $3) where id = $1",
            [job.id, String(err).slice(0, 500), 5 * 2 ** job.attempts],
          );
        }
      }
    }
    return jobs.length;
  }

  async #store(jobs: Job[]): Promise<void> {
    const groups = new Map<string, Prepared[]>();
    for (const job of jobs) {
      const frames = await this.#symbolicator.apply(this.#db, job.project_id, job.payload.release, parseStack(job.payload.stack));
      const fp = fingerprint(job.payload, frames);
      const key = `${job.project_id}/${fp}`;
      const group = groups.get(key);
      if (group) group.push({ job, frames, fingerprint: fp });
      else groups.set(key, [{ job, frames, fingerprint: fp }]);
    }
    await this.#db.tx(async (q) => {
      // A fixed lock order keeps concurrent workers from deadlocking on shared issues.
      for (const key of [...groups.keys()].sort()) await this.#storeGroup(q, groups.get(key)!);
      await q.query(
        "delete from ingest_queue where id in (select value::bigint from jsonb_array_elements_text($1::jsonb))",
        [JSON.stringify(jobs.map((j) => j.id))],
      );
    });
  }

  async #storeGroup(q: Queryable, group: Prepared[]): Promise<void> {
    const times = group.map((g) => g.job.payload.timestamp).sort();
    const latest = group.find((g) => g.job.payload.timestamp === times.at(-1))!;
    const { project_id: projectId, payload } = latest.job;

    // The no-op update locks the row and returns its status from before this batch.
    const [issue] = await q.query<{ id: string; status: string; inserted: boolean }>(
      `insert into issues (project_id, fingerprint, type, message, culprit, level, first_seen, last_seen)
       values ($1, $2, $3, $4, $5, $6, $7, $8)
       on conflict (project_id, fingerprint) do update set fingerprint = excluded.fingerprint
       returning id, status, (xmax = 0) as inserted`,
      [projectId, latest.fingerprint, payload.type, payload.message, culprit(latest.frames), payload.level, times[0], times.at(-1)],
    );
    const stored = await q.query<{ bucket: Date }>(
      `insert into events (project_id, id, issue_id, occurred_at, payload)
       select $1, (e->>'id')::uuid, $2, (e->>'timestamp')::timestamptz, e from jsonb_array_elements($3::jsonb) e
       on conflict do nothing
       returning date_trunc('hour', occurred_at) as bucket`,
      [projectId, issue!.id, JSON.stringify(group.map((g) => ({ ...g.job.payload, frames: g.frames })))],
    );
    if (!stored.length) {
      // Everything was a redelivery.
      if (issue!.inserted) await q.query("delete from issues where id = $1", [issue!.id]);
      return;
    }

    await q.query(
      `update issues set event_count = event_count + $2, level = $3, message = $4, culprit = $5,
         first_seen = least(first_seen, $6), last_seen = greatest(last_seen, $7),
         status = case when status = 'resolved' then 'unresolved' else status end
       where id = $1`,
      [issue!.id, stored.length, payload.level, payload.message, culprit(latest.frames), times[0], times.at(-1)],
    );
    const buckets = new Map<string, number>();
    for (const { bucket } of stored) buckets.set(bucket.toISOString(), (buckets.get(bucket.toISOString()) ?? 0) + 1);
    for (const [bucket, count] of buckets) {
      await q.query(
        `insert into issue_hourly (issue_id, bucket, count) values ($1, $2, $3)
         on conflict (issue_id, bucket) do update set count = issue_hourly.count + excluded.count`,
        [issue!.id, bucket, count],
      );
    }

    // Written in the same transaction, so an alert exists exactly when the change it reports does.
    const kind = issue!.inserted ? "new_issue" : issue!.status === "resolved" ? "regression" : null;
    if (kind) {
      await q.query(
        `insert into notifications (project_id, issue_id, kind)
         select id, $2, $3 from projects where id = $1 and webhook_url is not null`,
        [projectId, issue!.id, kind],
      );
    }
  }

  async deliverNotifications(): Promise<number> {
    const jobs = await this.#db.query<{
      id: number; kind: string; attempts: number; webhook_url: string | null; project: string;
      issue_id: string; type: string; message: string; culprit: string; level: string;
    }>(
      `with next as materialized (
         select id from notifications where attempts < ${MAX_ATTEMPTS} and run_after <= now()
         order by id limit 20 for update skip locked)
       update notifications n set attempts = attempts + 1, run_after = now() + interval '60 seconds'
       from next, projects p, issues i
       where n.id = next.id and p.id = n.project_id and i.id = n.issue_id
       returning n.id, n.kind, n.attempts, p.webhook_url, p.name as project, i.id as issue_id, i.type, i.message, i.culprit, i.level`,
    );
    await Promise.all(jobs.map(async (n) => {
      try {
        if (n.webhook_url) {
          const line = `[${n.project}] ${n.kind === "regression" ? "Regression" : "New issue"}: ${n.type}: ${n.message}`.slice(0, 1500);
          await postWebhook(n.webhook_url, {
            text: line, content: line, kind: n.kind, project: n.project,
            issue: { id: n.issue_id, type: n.type, message: n.message, culprit: n.culprit, level: n.level },
          }, this.#options.allowPrivateWebhooks);
        }
        await this.#db.query("delete from notifications where id = $1", [n.id]);
      } catch (err) {
        await this.#db.query(
          "update notifications set last_error = $2, run_after = now() + make_interval(secs => $3) where id = $1",
          [n.id, String(err).slice(0, 500), 5 * 2 ** n.attempts],
        );
      }
    }));
    return jobs.length;
  }

  async purge(): Promise<void> {
    const days = this.#options.retentionDays;
    await this.#db.query("delete from events where occurred_at < now() - make_interval(days => $1)", [days]);
    await this.#db.query("delete from issue_hourly where bucket < now() - make_interval(days => $1)", [days]);
    await this.#db.query("delete from ingest_queue where created_at < now() - make_interval(days => $1)", [days]);
    await this.#db.query("delete from notifications where created_at < now() - make_interval(days => $1)", [days]);
    await this.#db.query("delete from sessions where expires_at < now()");
  }
}
