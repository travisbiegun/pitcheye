import { NextRequest, NextResponse } from 'next/server';

export async function GET(req: NextRequest) {
  const raw = req.nextUrl.searchParams.get('next') ?? '/dashboard';
  const safePath = raw.startsWith('/') && !raw.startsWith('//') ? raw : '/dashboard';
  return NextResponse.redirect(new URL(safePath, req.url));
}
