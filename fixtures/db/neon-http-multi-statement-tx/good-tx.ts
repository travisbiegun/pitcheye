import { Pool } from '@neondatabase/serverless';
import { drizzle } from 'drizzle-orm/neon-serverless';
import { orders, ledger } from './schema';

const pool = new Pool({ connectionString: process.env.DATABASE_URL! });
const db = drizzle(pool);

export async function recordOrder(id: string, cents: number) {
  return db.transaction(async (tx) => {
    await tx.insert(orders).values({ id, cents });
    await tx.insert(ledger).values({ orderId: id, delta: cents });
  });
}
