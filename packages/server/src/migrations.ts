/** Append only: entry N is schema version N+1. Never edit one that has shipped. */
export const migrations: string[] = [
  `
  create table users (
    id uuid primary key default gen_random_uuid(),
    email text not null unique,
    password_hash text not null,
    created_at timestamptz not null default now()
  );

  create table sessions (
    token_hash text primary key,
    user_id uuid not null references users on delete cascade,
    expires_at timestamptz not null
  );

  create table projects (
    id uuid primary key default gen_random_uuid(),
    owner_id uuid not null references users on delete cascade,
    name text not null,
    public_key text not null unique,
    upload_token_hash text,
    webhook_url text,
    created_at timestamptz not null default now()
  );
  create index projects_owner on projects (owner_id);

  create table ingest_queue (
    id bigint generated always as identity primary key,
    project_id uuid not null references projects on delete cascade,
    payload jsonb not null,
    attempts int not null default 0,
    run_after timestamptz not null default now(),
    created_at timestamptz not null default now(),
    last_error text
  );
  create index ingest_queue_live on ingest_queue (id) where attempts < 5;

  create table issues (
    id uuid primary key default gen_random_uuid(),
    project_id uuid not null references projects on delete cascade,
    fingerprint text not null,
    type text not null,
    message text not null,
    culprit text not null,
    level text not null,
    status text not null default 'unresolved' check (status in ('unresolved', 'resolved', 'ignored')),
    event_count bigint not null default 0,
    first_seen timestamptz not null,
    last_seen timestamptz not null,
    unique (project_id, fingerprint)
  );
  create index issues_recent on issues (project_id, status, last_seen desc);

  -- The client-generated event id makes redelivery idempotent.
  create table events (
    project_id uuid not null references projects on delete cascade,
    id uuid not null,
    issue_id uuid not null references issues on delete cascade,
    occurred_at timestamptz not null,
    payload jsonb not null,
    primary key (project_id, id)
  );
  create index events_issue on events (issue_id, occurred_at desc);
  create index events_age on events (occurred_at);

  create table issue_hourly (
    issue_id uuid not null references issues on delete cascade,
    bucket timestamptz not null,
    count bigint not null,
    primary key (issue_id, bucket)
  );

  create table notifications (
    id bigint generated always as identity primary key,
    project_id uuid not null references projects on delete cascade,
    issue_id uuid not null references issues on delete cascade,
    kind text not null check (kind in ('new_issue', 'regression')),
    attempts int not null default 0,
    run_after timestamptz not null default now(),
    created_at timestamptz not null default now(),
    last_error text
  );

  create table source_maps (
    project_id uuid not null references projects on delete cascade,
    release text not null,
    filename text not null,
    content text not null,
    created_at timestamptz not null default now(),
    primary key (project_id, release, filename)
  );
  `,
];
