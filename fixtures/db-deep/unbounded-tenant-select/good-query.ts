import { eq } from 'drizzle-orm';
import { getDb } from '@app/db';
import { applications } from '@app/db/schema';

export async function listApplications(orgId: string) {
  const db = getDb();
  return db.select().from(applications).where(eq(applications.orgId, orgId)).limit(50);
}
