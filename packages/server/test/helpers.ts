import { randomUUID } from "node:crypto";
import { embedded, migrate, postgres, type Db } from "../src/db.ts";

/** Embedded Postgres by default; a throwaway schema on a real server when TEST_DATABASE_URL is set. */
export async function testDb(): Promise<Db> {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) {
    const db = await embedded();
    await migrate(db);
    return db;
  }
  const schema = `test_${randomUUID().replaceAll("-", "")}`;
  const admin = postgres(url, { max: 1 });
  await admin.exec(`create schema ${schema}`);
  const db = postgres(url, { options: `-c search_path=${schema}` });
  await migrate(db);
  return {
    ...db,
    async close() {
      await db.close();
      await admin.exec(`drop schema ${schema} cascade`);
      await admin.close();
    },
  };
}

export async function createProject(db: Db, webhookUrl: string | null = null) {
  const key = randomUUID();
  const [user] = await db.query<{ id: string }>("insert into users (email, password_hash) values ($1, 'x') returning id", [`${key}@test.dev`]);
  const [project] = await db.query<{ id: string }>(
    "insert into projects (owner_id, name, public_key, webhook_url) values ($1, 'Test', $2, $3) returning id", [user!.id, key, webhookUrl]);
  return { id: project!.id, key };
}
