import { sql } from 'drizzle-orm';
import { getDb } from '@app/db';
import { applications } from '@app/db/schema';

export async function listRecent(since: Date) {
  const db = getDb();
  // Hazard 1: passing raw Date into sql template with postgres-js
  const raw = await db.execute(sql`SELECT * FROM applications WHERE created_at > ${since}`);
  // Hazard 2: unbounded select on tenant table with no where clause
  const all = await db.select().from(applications);
  return { raw, all };
}
