import { useCallback, useEffect, useState, type FormEvent } from "react";
import { api, ApiError, useApi, type Project } from "./api.ts";
import { IssueView } from "./IssueView.tsx";
import { IssueList } from "./IssueList.tsx";
import { Setup } from "./Setup.tsx";

const readRoute = () => location.hash.replace(/^#\/?/, "").split("/");

export function App() {
  const [email, setEmail] = useState<string | null>();
  const [offline, setOffline] = useState(false);
  useEffect(() => {
    api<{ email: string }>("/me").then((u) => setEmail(u.email), (err) => {
      if (err instanceof ApiError && err.status === 401) setEmail(null);
      else setOffline(true);
    });
    const out = () => setEmail(null);
    addEventListener("signed-out", out);
    return () => removeEventListener("signed-out", out);
  }, []);
  if (offline) return <p className="notice">The server is not reachable. Reload to try again.</p>;
  if (email === undefined) return null;
  return email === null ? <SignIn onDone={setEmail} /> : <Shell email={email} onSignOut={() => setEmail(null)} />;
}

export const Logo = () => (
  <span className="logo">
    <svg viewBox="0 0 32 32" aria-hidden="true"><path d="M2 20h9l4-12 4 17 3-9h8" /></svg>
    Faultline
  </span>
);

function SignIn({ onDone }: { onDone: (email: string) => void }) {
  const { data: config } = useApi<{ demo: boolean; allowRegistration: boolean }>("/config");
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const form = new FormData(e.currentTarget);
    setBusy(true);
    setError("");
    try {
      const user = await api<{ email: string }>(creating ? "/auth/register" : "/auth/login", "POST", { email: form.get("email"), password: form.get("password") });
      onDone(user.email);
    } catch (err) {
      setError((err as Error).message);
      setBusy(false);
    }
  }
  if (!config) return null;
  return (
    <main className="signin">
      <Logo />
      <h1>{creating ? "Create your account" : "Sign in"}</h1>
      <form onSubmit={submit}>
        <label>Email<input name="email" type="email" autoComplete="email" required defaultValue={config.demo ? "demo@faultline.dev" : ""} /></label>
        <label>Password
          <input name="password" type="password" required minLength={creating ? 10 : undefined}
            autoComplete={creating ? "new-password" : "current-password"} defaultValue={config.demo ? "demo-password" : ""} />
        </label>
        {error && <p className="error" role="alert">{error}</p>}
        <button className="primary" disabled={busy}>{creating ? "Create account" : "Sign in"}</button>
      </form>
      {config.demo && !creating && <p className="muted">Demo server: the details are filled in, and data is reset on restart.</p>}
      {config.allowRegistration && (
        <button className="link" onClick={() => { setCreating(!creating); setError(""); }}>
          {creating ? "I already have an account" : "Create an account"}
        </button>
      )}
    </main>
  );
}

function Shell({ email, onSignOut }: { email: string; onSignOut: () => void }) {
  const [route, setRoute] = useState(readRoute);
  const { data: projects, error, reload } = useApi<Project[]>("/projects");
  useEffect(() => {
    const update = () => { setRoute(readRoute()); scrollTo(0, 0); };
    addEventListener("hashchange", update);
    return () => removeEventListener("hashchange", update);
  }, []);
  const signOut = useCallback(async () => {
    await api("/auth/logout", "POST").catch(() => {});
    onSignOut();
  }, [onSignOut]);

  const [page, id] = route;
  // An issue page does not name its project, so IssueView links back by itself.
  const project = projects?.find((p) => p.id === id) ?? (page === "issue" ? undefined : projects?.[0]);
  let content;
  if (error && !projects) content = <p className="notice">{error}</p>;
  else if (!projects) content = null;
  else if (page === "issue" && id) content = <IssueView key={id} id={id} />;
  else if (page === "new" || !project) content = <NewProject onCreated={(p) => { reload(); location.hash = `#/setup/${p.id}`; }} />;
  else if (page === "setup") content = <Setup key={project.id} project={project} onChange={reload} />;
  else content = <IssueList key={project.id} project={project} />;

  return (
    <>
      <header className="top">
        <a href="#/" aria-label="Faultline home"><Logo /></a>
        {!!projects?.length && (
          <select aria-label="Project" value={page === "new" ? "new" : project?.id ?? ""} onChange={(e) => (location.hash = e.target.value === "new" ? "#/new" : `#/project/${e.target.value}`)}>
            {!project && page !== "new" && <option value="" disabled>Choose a project</option>}
            {projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
            <option value="new">New project…</option>
          </select>
        )}
        {project && page !== "new" && (
          <nav>
            <a href={`#/project/${project.id}`} aria-current={page !== "setup" ? "page" : undefined}>Issues</a>
            <a href={`#/setup/${project.id}`} aria-current={page === "setup" ? "page" : undefined}>Setup</a>
          </nav>
        )}
        <span className="account"><span className="muted">{email}</span><button className="link" onClick={signOut}>Sign out</button></span>
      </header>
      <main className="page">{content}</main>
    </>
  );
}

function NewProject({ onCreated }: { onCreated: (p: Project) => void }) {
  const [error, setError] = useState("");
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    try {
      onCreated(await api<Project>("/projects", "POST", { name: new FormData(e.currentTarget).get("name") }));
    } catch (err) {
      setError((err as Error).message);
    }
  }
  return (
    <section className="narrow">
      <h1>New project</h1>
      <p className="muted">Use one project per application, so its errors are grouped and alerted on their own.</p>
      <form onSubmit={submit}>
        <label>Name<input name="name" required maxLength={80} placeholder="Storefront" autoFocus /></label>
        {error && <p className="error" role="alert">{error}</p>}
        <button className="primary">Create project</button>
      </form>
    </section>
  );
}
