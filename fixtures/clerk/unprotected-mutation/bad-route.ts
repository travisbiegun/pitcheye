import { NextResponse } from 'next/server';
import { getDb } from '@app/db';
import { listings } from '@app/db/schema';

export async function POST(req: Request) {
  const body = await req.json();
  const db = getDb();
  const [created] = await db.insert(listings).values({ title: body.title }).returning();
  return NextResponse.json(created, { status: 201 });
}
