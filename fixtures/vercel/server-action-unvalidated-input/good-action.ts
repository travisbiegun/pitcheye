'use server';
import { z } from 'zod';
import { auth } from '@clerk/nextjs/server';
import { getDb } from '@app/db';
import { profiles } from '@app/db/schema';
import { eq } from 'drizzle-orm';

const UpdateProfileSchema = z.object({ displayName: z.string().min(1).max(80) });

export async function updateProfile(raw: unknown) {
  const { userId } = await auth();
  if (!userId) throw new Error('Unauthorized');
  const input = UpdateProfileSchema.parse(raw);
  await getDb().update(profiles).set({ displayName: input.displayName }).where(eq(profiles.userId, userId));
}
