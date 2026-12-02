import { sql } from 'drizzle-orm';
import { getDb } from '@app/db';

export async function findRecentApplications(since: Date) {
  const db = getDb();
  return db.execute(sql`SELECT id, status FROM applications WHERE created_at > ${since.toISOString()}`);
}
