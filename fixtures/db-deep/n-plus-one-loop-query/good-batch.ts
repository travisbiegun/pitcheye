import { inArray } from 'drizzle-orm';
import { getDb } from '@app/db';
import { users } from '@app/db/schema';

export async function loadOwners(ownerIds: string[]) {
  const db = getDb();
  return db.select().from(users).where(inArray(users.id, ownerIds));
}
