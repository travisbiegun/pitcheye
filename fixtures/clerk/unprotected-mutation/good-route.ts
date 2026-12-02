import { auth } from '@clerk/nextjs/server';
import { NextResponse } from 'next/server';
import { getDb } from '@app/db';
import { listings } from '@app/db/schema';

export async function POST(req: Request) {
  const { userId } = await auth();
  if (!userId) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  const body = await req.json();
  const db = getDb();
  const [created] = await db.insert(listings).values({ title: body.title, ownerId: userId }).returning();
  return NextResponse.json(created, { status: 201 });
}
