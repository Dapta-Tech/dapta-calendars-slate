/**
 * A disposable database for a spec, per dialect: SQLite in memory, or a fresh
 * Postgres schema (dropped on close) on `DATABASE_URL`. Test-only (excluded from
 * the build, like the other `*.fixture.ts`).
 */
import { randomUUID } from 'node:crypto';
import { createDb, type Db } from './client';

export const pgUrl = process.env.DATABASE_URL ?? '';
export const isPg = /^postgres(ql)?:\/\//.test(pgUrl);

/** Each Postgres case gets its own schema (named `<prefix>_<uuid>`); no existing tables are reset. */
export async function database(
  dialect: 'sqlite' | 'postgres',
  prefix: string,
): Promise<{ db: Db; close: () => Promise<void> }> {
  if (dialect === 'sqlite') {
    const db = await createDb('file::memory:');
    return { db, close: () => db.close() };
  }
  const admin = await createDb(pgUrl);
  const schema = `${prefix}_${randomUUID().replaceAll('-', '')}`;
  // Keep the shared extension outside the disposable schema.
  await admin.execRaw('CREATE EXTENSION IF NOT EXISTS btree_gist WITH SCHEMA public');
  await admin.execRaw(`CREATE SCHEMA "${schema}"`);
  const url = new URL(pgUrl);
  url.searchParams.set('search_path', `${schema},public`);
  const db = await createDb(url.toString());
  return {
    db,
    close: async () => {
      await db.close();
      await admin.execRaw(`DROP SCHEMA "${schema}" CASCADE`);
      await admin.close();
    },
  };
}
