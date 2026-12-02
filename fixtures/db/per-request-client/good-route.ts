import { NextResponse } from 'next/server';
import { getDb } from '@app/db';

export async function GET() {
  const db = getDb();
  const rows = await db.execute('select 1');
  return NextResponse.json(rows);
}
