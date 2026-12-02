import { and, eq, gt } from 'drizzle-orm';
import { getDb } from '@app/db';
import { applications } from '@app/db/schema';

export async function listRecentForTenant(tenantId: string, since: Date) {
  const db = getDb();
  return db
    .select()
    .from(applications)
    .where(and(eq(applications.tenantId, tenantId), gt(applications.createdAt, since)))
    .limit(50);
}
