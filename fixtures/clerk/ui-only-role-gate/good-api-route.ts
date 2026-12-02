import { auth } from '@clerk/nextjs/server';
import { NextResponse } from 'next/server';
import { getDb } from '@app/db';
import { listings } from '@app/db/schema';
import { eq } from 'drizzle-orm';

export async function POST(req: Request) {
  const { userId, sessionClaims } = await auth();
  if (!userId || sessionClaims?.metadata?.role !== 'admin') {
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
  }
  const { listingId } = await req.json();
  await getDb().update(listings).set({ status: 'approved' }).where(eq(listings.id, listingId));
  return NextResponse.json({ ok: true });
}
