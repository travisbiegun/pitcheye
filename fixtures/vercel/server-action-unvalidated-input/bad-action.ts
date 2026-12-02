'use server';
import { auth } from '@clerk/nextjs/server';
import { getDb } from '@app/db';
import { profiles } from '@app/db/schema';
import { eq } from 'drizzle-orm';

export async function updateProfile(payload: any) {
  const { userId } = await auth();
  if (!userId) throw new Error('Unauthorized');
  await getDb().update(profiles).set(payload).where(eq(profiles.userId, userId));
}
