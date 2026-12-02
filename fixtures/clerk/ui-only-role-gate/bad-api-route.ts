import { auth } from '@clerk/nextjs/server';
import { NextResponse } from 'next/server';
import { getDb } from '@app/db';
import { listings } from '@app/db/schema';
import { eq } from 'drizzle-orm';

export async function POST(req: Request) {
  const { userId } = await auth();
  if (!userId) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  // BUG: checks logged-in userId only, never enforces role === 'admin'
  const { listingId } = await req.json();
  await getDb().update(listings).set({ status: 'approved' }).where(eq(listings.id, listingId));
  return NextResponse.json({ ok: true });
}
