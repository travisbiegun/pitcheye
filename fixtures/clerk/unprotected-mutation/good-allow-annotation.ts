import { NextResponse } from 'next/server';
import { getDb } from '@app/db';
import { newsletterSubscribers } from '@app/db/schema';

// pitcheye-allow: public-mutation (public newsletter signup form)
export async function POST(req: Request) {
  const { email } = await req.json();
  const db = getDb();
  await db.insert(newsletterSubscribers).values({ email }).onConflictDoNothing();
  return NextResponse.json({ ok: true });
}
