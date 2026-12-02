import { NextResponse } from 'next/server';

export async function GET() {
  const res = await fetch('https://partner.example.com/api/availability');
  return NextResponse.json(await res.json());
}
