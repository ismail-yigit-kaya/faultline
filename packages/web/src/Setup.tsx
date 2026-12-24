import { useState, type FormEvent } from "react";
import { api, type Project } from "./api.ts";

export function Setup({ project, onChange }: { project: Project; onChange: () => void }) {
  const dsn = `${location.origin}/api/ingest/${project.publicKey}`;
  const [note, setNote] = useState<{ at: string; text: string; bad?: boolean }>();
  const [token, setToken] = useState("");
  const attempt = async (at: string, done: string, run: () => Promise<unknown>) => {
    setNote(undefined);
    try {
      await run();
      setNote({ at, text: done });
    } catch (err) {
      setNote({ at, text: (err as Error).message, bad: true });
    }
  };
  const message = (at: string) => note?.at === at && <p className={note.bad ? "error" : "ok"} role="status">{note.text}</p>;

  const sendTest = () => attempt("test", "Sent. It appears under Issues within a second or two.", () => {
    const e = new Error("Test event from the setup page");
    e.name = "FaultlineTest";
    return api(`/ingest/${project.publicKey}`, "POST", { events: [{ id: crypto.randomUUID?.(), timestamp: new Date().toISOString(), type: e.name, message: e.message, level: "info", stack: e.stack, runtime: navigator.userAgent }] });
  });
  const saveWebhook = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const webhookUrl = new FormData(e.currentTarget).get("webhook");
    void attempt("webhook", webhookUrl ? "Saved. New issues and regressions will be posted there." : "Alerts are off.", async () => {
      await api(`/projects/${project.id}`, "PATCH", { webhookUrl });
      onChange();
    });
  };
  const createToken = () => attempt("token", "Copy it now: it is not shown again, and any earlier token has stopped working.", async () =>
    setToken((await api<{ token: string }>(`/projects/${project.id}/upload-token`, "POST")).token));

  return (
    <div className="narrow setup">
      <h1>Connect {project.name}</h1>
      <section>
        <h2>Add the SDK</h2>
        <p>Put this before your other scripts. Uncaught errors are reported from then on.</p>
        <pre className="snippet">{`<script type="module">
  import { init } from "${location.origin}/sdk.js";
  init({ dsn: "${dsn}", release: "my-app@1.0.0" });
</script>`}</pre>
        <p>To report an error you handle yourself:</p>
        <pre className="snippet">{`import { captureException } from "${location.origin}/sdk.js";

captureException(error, { tags: { feature: "checkout" } });`}</pre>
        <button onClick={sendTest}>Send a test event</button>
        {message("test")}
      </section>
      <section>
        <h2>Alerts</h2>
        <form onSubmit={saveWebhook}>
          <label>Webhook URL<input name="webhook" type="url" defaultValue={project.webhookUrl ?? ""} placeholder="https://" /></label>
          <p className="muted">Called when an issue is new, or comes back after you resolved it.</p>
          <button>Save webhook</button>
          {message("webhook")}
        </form>
      </section>
      <section>
        <h2>Source maps</h2>
        <p>Upload the maps for each release to see original code instead of minified lines. The release must match the one passed to <code>init</code>.</p>
        <button onClick={createToken}>Create upload token</button>
        {message("token")}
        {token && <pre className="snippet">{token}</pre>}
        <pre className="snippet">{`node scripts/upload-sourcemaps.ts \\
  --url ${location.origin} --project ${project.id} \\
  --release my-app@1.0.0 --dir dist
# reads the token from FAULTLINE_TOKEN`}</pre>
      </section>
    </div>
  );
}
