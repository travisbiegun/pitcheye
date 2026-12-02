import { eq } from 'drizzle-orm';
import { getDb } from '@app/db';
import { users } from '@app/db/schema';

export async function loadOwners(ownerIds: string[]) {
  const db = getDb();
  const out = [];
  for (const id of ownerIds) {
    const rows = await db.select().from(users).where(eq(users.id, id));
    out.push(rows[0]);
  }
  return out;
}
