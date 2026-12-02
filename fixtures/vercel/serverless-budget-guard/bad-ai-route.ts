import { NextResponse } from 'next/server';
import { generateText } from 'ai';

export async function POST(req: Request) {
  const { prompt } = await req.json();
  const result = await generateText({ model: 'gpt-5' as any, prompt });
  return NextResponse.json({ text: result.text });
}
