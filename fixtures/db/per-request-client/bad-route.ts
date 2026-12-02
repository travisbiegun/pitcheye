import { NextResponse } from 'next/server';
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';

export async function GET() {
  const client = postgres(process.env.DATABASE_URL!);
  const db = drizzle(client);
  const rows = await db.execute('select 1');
  return NextResponse.json(rows);
}
