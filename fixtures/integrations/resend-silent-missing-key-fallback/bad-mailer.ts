import { Resend } from 'resend';
import { NextResponse } from 'next/server';

export async function sendWelcomeResponse(to: string) {
  try {
    const resend = new Resend(process.env.RESEND_API_KEY);
    await resend.emails.send({
      from: 'hello@pitcheye.dev',
      to,
      subject: 'Welcome',
      text: 'Welcome aboard.',
    });
    return NextResponse.json({ sent: true }, { status: 200 });
  } catch {
    return NextResponse.json({ ok: true, skipped: true }, { status: 200 });
  }
}
