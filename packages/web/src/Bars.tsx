import type { Hourly } from "./api.ts";

const HOUR = 3_600_000;

/** Events per hour over the last 24 hours. */
export function Bars({ hourly, large = false }: { hourly: Hourly; large?: boolean }) {
  const counts = new Map(hourly);
  const end = Math.floor(Date.now() / HOUR) * HOUR;
  const hours = Array.from({ length: 24 }, (_, i) => end - (23 - i) * HOUR);
  const values = hours.map((h) => counts.get(h) ?? 0);
  const max = Math.max(1, ...values);
  const total = values.reduce((a, b) => a + b, 0);
  const hour = (t: number) => new Date(t).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
  return (
    <figure className={large ? "bars large" : "bars"} role="img" aria-label={`${total} events in 24 hours, at most ${max} in one hour`}>
      {large && <span className="peak">{max}</span>}
      <div>
        {values.map((v, i) => (
          <i key={hours[i]} title={`${hour(hours[i]!)}: ${v} events`}><b style={{ height: v ? `max(2px, ${(v / max) * 100}%)` : 0 }} /></i>
        ))}
      </div>
      {large && <figcaption>{[0, 6, 12, 18, 23].map((i) => <span key={i} style={{ left: `${((i + 0.5) / 24) * 100}%` }}>{hour(hours[i]!)}</span>)}</figcaption>}
    </figure>
  );
}
