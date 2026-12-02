import { revalidatePath } from 'next/cache';
import { NextResponse } from 'next/server';

export async function POST() {
  revalidatePath('/browse');
  return NextResponse.json({ ok: true });
}
