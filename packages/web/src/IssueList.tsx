import { useDeferredValue, useState } from "react";
import { useApi, type Hourly, type Issue, type Project, type Status } from "./api.ts";
import { Bars } from "./Bars.tsx";
import { ago, dateTime, number } from "./format.ts";

// Written out: CSS capitalize yields "İgnored" on Turkish systems.
const LABEL: Record<Status, string> = { unresolved: "Unresolved", resolved: "Resolved", ignored: "Ignored" };
const EMPTY: Record<Status, string> = { unresolved: "Nothing is broken right now.", resolved: "No resolved issues yet.", ignored: "No ignored issues." };

export function IssueList({ project }: { project: Project }) {
  const [status, setStatus] = useState<Status>("unresolved");
  const [sort, setSort] = useState("recent");
  const [search, setSearch] = useState("");
  const [offset, setOffset] = useState(0);
  const q = useDeferredValue(search.trim());
  const params = new URLSearchParams({ status, sort, q, offset: String(offset) });
  const { data, error } = useApi<{ issues: (Issue & { hourly: Hourly })[]; hasMore: boolean }>(`/projects/${project.id}/issues?${params}`, 4000);
  const { data: stats } = useApi<{ unresolved: number; fresh: number; hourly: Hourly }>(`/projects/${project.id}/stats`, 4000);
  const total = stats?.hourly.reduce((sum, [, n]) => sum + n, 0) ?? 0;

  return (
    <>
      <section className="overview">
        <dl>
          <div><dt>Events, last 24 h</dt><dd>{stats ? number.format(total) : "–"}</dd></div>
          <div><dt>Unresolved issues</dt><dd>{stats ? number.format(stats.unresolved) : "–"}</dd></div>
          <div><dt>First seen today</dt><dd>{stats ? number.format(stats.fresh) : "–"}</dd></div>
        </dl>
        {stats && <Bars hourly={stats.hourly} large />}
      </section>
      <div className="filters">
        <div className="tabs" role="group" aria-label="Status">
          {(["unresolved", "resolved", "ignored"] as const).map((s) => (
            <button key={s} aria-pressed={s === status} onClick={() => { setStatus(s); setOffset(0); }}>{LABEL[s]}</button>
          ))}
        </div>
        <input type="search" aria-label="Search issues" placeholder="Search type, message or function" value={search} onChange={(e) => { setSearch(e.target.value); setOffset(0); }} />
        <select aria-label="Sort" value={sort} onChange={(e) => { setSort(e.target.value); setOffset(0); }}>
          <option value="recent">Last seen</option>
          <option value="count">Most events</option>
        </select>
      </div>
      {error && <p className="error" role="alert">{error}</p>}
      {data && !data.issues.length && (
        <div className="empty">
          <p>{q ? `No ${status} issue matches “${q}”.` : EMPTY[status]}</p>
          {!q && status === "unresolved" && <a href={`#/setup/${project.id}`}>Connect an application</a>}
        </div>
      )}
      {!!data?.issues.length && (
        <ul className="issues">
          {data.issues.map((issue) => (
            <li key={issue.id}>
              <a href={`#/issue/${issue.id}`}>
                <span className={`level ${issue.level}`}>{issue.level}</span>
                <span className="what"><strong>{issue.type}</strong> <span>{issue.message}</span><small>{issue.culprit || "no stack trace"}</small></span>
                <Bars hourly={issue.hourly} />
                <span className="count"><strong>{number.format(issue.count)}</strong><small>{issue.count === 1 ? "event" : "events"}</small></span>
                <time dateTime={issue.lastSeen} title={dateTime(issue.lastSeen)}>{ago(issue.lastSeen)}</time>
              </a>
            </li>
          ))}
        </ul>
      )}
      {(offset > 0 || data?.hasMore) && (
        <div className="pager">
          <button disabled={!offset} onClick={() => setOffset(Math.max(0, offset - 50))}>Previous</button>
          <button disabled={!data?.hasMore} onClick={() => setOffset(offset + 50)}>Next</button>
        </div>
      )}
    </>
  );
}
