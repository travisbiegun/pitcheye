import { neon } from '@neondatabase/serverless';
import { drizzle } from 'drizzle-orm/neon-http';
import { orders, ledger } from './schema';

const sql = neon(process.env.DATABASE_URL!);
const db = drizzle(sql);

export async function recordOrder(id: string, cents: number) {
  return db.transaction(async (tx) => {
    await tx.insert(orders).values({ id, cents });
    await tx.insert(ledger).values({ orderId: id, delta: cents });
  });
}
