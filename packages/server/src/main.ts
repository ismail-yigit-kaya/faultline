import { buildApp } from "./app.ts";
import { loadConfig } from "./config.ts";
import { embedded, migrate, postgres } from "./db.ts";
import { DEMO, seedDemo } from "./demo.ts";
import { Worker } from "./worker.ts";

const config = loadConfig(process.argv.slice(2));
const db = config.databaseUrl ? postgres(config.databaseUrl) : await embedded();
await migrate(db);
if (config.demo) await seedDemo(db);

const worker = config.role !== "api" ? new Worker(db, config) : null;
worker?.start();
const app = config.role !== "worker" ? await buildApp(db, config) : null;
if (app) {
  await app.listen({ port: config.port, host: config.host });
  console.log(`Faultline is running on http://localhost:${config.port}`);
  if (config.demo) console.log(`Demo sign-in: ${DEMO.email} / ${DEMO.password} (data is in memory only)`);
} else {
  console.log("Faultline worker is running");
}

let stopping = false;
for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, async () => {
    if (stopping) return;
    stopping = true;
    await app?.close();
    await worker?.stop();
    await db.close();
    process.exit(0);
  });
}
