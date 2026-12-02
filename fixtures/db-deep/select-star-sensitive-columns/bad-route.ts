import { eq } from 'drizzle-orm';
import { NextResponse } from 'next/server';
import { getDb } from '@app/db';
import { users } from '@app/db/schema';

export async function GET(req: Request) {
  const id = new URL(req.url).searchParams.get('id')!;
  const [user] = await getDb().select().from(users).where(eq(users.id, id));
  return NextResponse.json(user);
}
