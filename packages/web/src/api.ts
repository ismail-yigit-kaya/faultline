import { useCallback, useEffect, useState } from "react";

export type Status = "unresolved" | "resolved" | "ignored";
export type Hourly = [time: number, count: number][];
export interface Project { id: string; name: string; publicKey: string; webhookUrl: string | null }
export interface Issue {
  id: string; projectId: string; type: string; message: string; culprit: string;
  level: "fatal" | "error" | "warning" | "info"; status: Status; count: number; firstSeen: string; lastSeen: string;
}
export interface Frame { fn: string; file: string; line: number; col: number; inApp: boolean; context?: { start: number; lines: string[] } }
export interface ErrorEvent {
  id: string; timestamp: string; type: string; message: string; stack: string; release: string; environment: string;
  url: string; runtime: string; user: string; tags: Record<string, string>; frames: Frame[];
  breadcrumbs: { timestamp: string; category: string; message: string }[];
}

export class ApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export async function api<T>(path: string, method = "GET", body?: unknown): Promise<T> {
  const res = await fetch(`/api${path}`, {
    method, ...(body !== undefined && { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(res.status, data.error ?? `Request failed (${res.status})`);
  return data as T;
}

/** Loads a path and keeps it fresh while the tab is visible. Answers for an outdated path are ignored. */
export function useApi<T>(path: string, pollMs = 0) {
  const [state, setState] = useState<{ path: string; data?: T; error?: string }>({ path });
  const [version, setVersion] = useState(0);
  useEffect(() => {
    let live = true;
    const load = () =>
      api<T>(path).then(
        (data) => live && setState({ path, data }),
        (err: Error) => {
          if (!live) return;
          if (err instanceof ApiError && err.status === 401) dispatchEvent(new Event("signed-out"));
          setState((s) => ({ path, data: s.path === path ? s.data : undefined, error: err.message }));
        },
      );
    void load();
    const timer = pollMs ? setInterval(() => document.hidden || void load(), pollMs) : undefined;
    return () => { live = false; clearInterval(timer); };
  }, [path, pollMs, version]);
  const reload = useCallback(() => setVersion((v) => v + 1), []);
  return { data: state.path === path ? state.data : undefined, error: state.path === path ? state.error : undefined, reload };
}
