# Faultline

Self-hosted error tracking. Applications report their errors through a small SDK; Faultline groups them into issues, maps minified code back to the original source, and calls a webhook when something new breaks or a fixed bug returns.

![Issue list](docs/issues.png)

## Try it

Needs Node.js 24 or newer. No database or Docker required: the demo runs Postgres in-process and fills it with sample data.

```sh
npm install
npm run demo
```

Open http://localhost:4000. The sign-in form is already filled in.

## Report errors from an app

```html
<script type="module">
  import { init } from "http://localhost:4000/sdk.js";
  init({ dsn: "http://localhost:4000/api/ingest/YOUR_KEY", release: "my-app@1.0.0" });
</script>
```

The project's **Setup** page shows this snippet with your key. The same file works in Node.js. It captures uncaught errors and unhandled rejections, records recent clicks and requests as breadcrumbs, batches and retries, and has no dependencies.

![Issue detail](docs/issue.png)

## How it works

```mermaid
flowchart LR
  SDK[SDK in browser or Node] -->|batch of events| API[Ingest API]
  API -->|insert, answer 202| Q[(ingest_queue)]
  Q -->|SKIP LOCKED lease| W[Workers]
  W -->|symbolicate, fingerprint, group| DB[(issues, events, hourly counts)]
  W -->|same transaction| N[(notifications)]
  N -->|retry with backoff| H[Webhook]
  DB --> UI[React dashboard]
```

### Design decisions

- **Postgres is the queue.** A second system such as Kafka or Redis would add operations work without being needed at this scale. Workers claim rows with `FOR UPDATE SKIP LOCKED` and hold a 60-second lease, so more workers can be added, and a crashed worker's batch runs again.
- **At-least-once delivery, counted once.** The SDK retries and leases can expire, so events may arrive twice. Each event id is created by the client and unique per project; counters only move for rows that were really inserted.
- **Grouping ignores what deploys change.** The fingerprint is the error type plus the top five application frames, without line numbers, hosts or bundle hashes. Errors without a stack are grouped by message with numbers and ids removed.
- **Transactional outbox for alerts.** An alert is written in the same transaction as the change it describes, so a crash cannot lose it. Receivers can occasionally get one twice.
- **One bad event cannot block the queue.** A failing batch is retried one event at a time; events that fail five times are set aside and counted in `/health`.
- **Webhooks cannot reach the internal network.** Addresses are checked when connecting, after DNS resolution, and redirects are not followed.

### Performance

`npm run load` measures the full path. On one Windows 11 development machine, with PostgreSQL, one API process, two workers and the load generator all sharing it, 40,000 events across 200 issues gave:

| | |
|---|---|
| Accepted | ~20,000 events/s (batches of 20) |
| Processed end to end | ~1,700 events/s |
| Request latency | p50 12 ms, p95 23 ms, p99 81 ms |

Bursts are absorbed by the queue. The worker is the bottleneck: it makes several round trips per issue in each batch, so writing all issues of a batch in one statement is the next improvement.

## Run it for real

```sh
cp .env.example .env   # set POSTGRES_PASSWORD
docker compose up --build
```

Create your account, then set `ALLOW_REGISTRATION=false`. Behind HTTPS, set `COOKIE_SECURE=true` and `TRUST_PROXY=true`.

| Variable | Default | |
|---|---|---|
| `DATABASE_URL` | – | Postgres connection string |
| `ROLE` | `all` | `api`, `worker`, or both in one process |
| `RETENTION_DAYS` | `30` | Events older than this are deleted |
| `INGEST_REQUESTS_PER_MINUTE` | `6000` | Per project key and API process |
| `ALLOW_PRIVATE_WEBHOOKS` | `false` | Allow webhooks to internal addresses |

### Source maps

Create an upload token on the Setup page, then in CI:

```sh
FAULTLINE_TOKEN=... node scripts/upload-sourcemaps.ts --url https://errors.example.com --project PROJECT_ID --release my-app@1.0.0 --dir dist
```

## Development

```sh
npm run dev        # API and worker with demo data, restarts on change
npm run dev:web    # dashboard with hot reload
npm test           # embedded Postgres; set TEST_DATABASE_URL to use a server
npm run typecheck
```

```
packages/sdk      browser and Node.js client, one file
packages/server   API, worker, grouping, source maps, webhooks
packages/web      React dashboard
scripts           load test, source map upload
```

## Known limits

- One owner per project; there are no teams or roles yet.
- Rate limits are kept in memory, so each API process counts separately.
- Issue search scans a project's issues, which will need a trigram index for very large projects.

## License

MIT
