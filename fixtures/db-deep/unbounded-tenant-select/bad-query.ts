import { getDb } from '@app/db';
import { applications } from '@app/db/schema';

export async function listApplications() {
  const db = getDb();
  return db.select().from(applications);
}
