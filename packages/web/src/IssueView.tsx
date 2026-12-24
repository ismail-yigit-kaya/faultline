import { useState } from "react";
import { api, useApi, type ErrorEvent, type Frame, type Issue, type Status } from "./api.ts";
import { ago, clock, dateTime, number } from "./format.ts";

export function IssueView({ id }: { id: string }) {
  const { data, error, reload } = useApi<{ issue: Issue; events: ErrorEvent[] }>(`/issues/${id}`, 5000);
  const [eventId, setEventId] = useState<string>();
  const [failure, setFailure] = useState("");
  if (!data) return error ? <p className="notice">{error}</p> : null;
  const { issue, events } = data;
  const index = Math.max(0, events.findIndex((e) => e.id === eventId));
  const event = events[index];

  async function setStatus(status: Status) {
    setFailure("");
    try {
      await api(`/issues/${id}`, "PATCH", { status });
      reload();
    } catch (err) {
      setFailure((err as Error).message);
    }
  }
  const facts = event ? Object.entries({
    environment: event.environment, release: event.release, user: event.user, url: event.url, runtime: event.runtime, ...event.tags,
  }).filter(([, v]) => v) : [];

  return (
    <article>
      <a className="back" href={`#/project/${issue.projectId}`}>← All issues</a>
      <header className="issue-head">
        <div>
          <span className={`level ${issue.level}`}>{issue.level}</span>
          <h1>{issue.type}</h1>
          <p className="message">{issue.message}</p>
        </div>
        <div className="actions">
          {issue.status === "unresolved" ? (
            <><button className="primary" onClick={() => setStatus("resolved")}>Resolve</button><button onClick={() => setStatus("ignored")}>Ignore</button></>
          ) : (
            <><span className="muted">{issue.status}</span><button onClick={() => setStatus("unresolved")}>Reopen</button></>
          )}
        </div>
      </header>
      {failure && <p className="error" role="alert">{failure}</p>}
      <p className="muted">
        {number.format(issue.count)} {issue.count === 1 ? "event" : "events"} · first seen <time title={dateTime(issue.firstSeen)}>{ago(issue.firstSeen)}</time> · last seen <time title={dateTime(issue.lastSeen)}>{ago(issue.lastSeen)}</time>
      </p>
      {!event ? <p className="empty">The individual events have passed the retention period.</p> : (
        <div className="detail">
          <div>
            <div className="event-nav">
              <h2>{dateTime(event.timestamp)}</h2>
              <button disabled={index === 0} onClick={() => setEventId(events[index - 1]!.id)}>Newer</button>
              <button disabled={index === events.length - 1} onClick={() => setEventId(events[index + 1]!.id)}>Older</button>
            </div>
            <Stack key={event.id} event={event} />
            {!!event.breadcrumbs.length && (
              <section>
                <h2>Before the error</h2>
                <ol className="crumbs">
                  {event.breadcrumbs.map((c, i) => <li key={i}><time>{clock(c.timestamp)}</time><span>{c.category}</span><span>{c.message}</span></li>)}
                  <li className="last"><time>{clock(event.timestamp)}</time><span>{event.type}</span><span>{event.message}</span></li>
                </ol>
              </section>
            )}
          </div>
          <aside><h2>Context</h2><dl>{facts.map(([k, v]) => <div key={k}><dt>{k}</dt><dd>{v}</dd></div>)}</dl></aside>
        </div>
      )}
    </article>
  );
}

function Stack({ event }: { event: ErrorEvent }) {
  const [all, setAll] = useState(false);
  if (!event.frames.length) return <section><h2>Stack trace</h2><p className="muted">This event was sent without a stack trace.</p></section>;
  const own = event.frames.filter((f) => f.inApp);
  const hidden = own.length ? event.frames.length - own.length : 0;
  const shown = all || !own.length ? event.frames : own;
  return (
    <section>
      <h2>Stack trace</h2>
      <ol className="stack">{shown.map((f, i) => <StackFrame key={i} frame={f} />)}</ol>
      {hidden > 0 && <button className="link" onClick={() => setAll(!all)}>{all ? "Hide" : "Show"} {hidden} library {hidden === 1 ? "frame" : "frames"}</button>}
    </section>
  );
}

const StackFrame = ({ frame }: { frame: Frame }) => (
  <li className={frame.inApp ? "" : "library"}>
    <div><strong>{frame.fn}</strong> <span>{frame.file}:{frame.line}:{frame.col}</span></div>
    {frame.context && (
      <pre>{frame.context.lines.map((line, i) => {
        const n = frame.context!.start + i;
        return <code key={n} className={n === frame.line ? "hit" : ""}><i>{n}</i>{line || " "}</code>;
      })}</pre>
    )}
  </li>
);
