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
  } catch (err) {
    if (process.env.NODE_ENV === 'production') {
      console.error('Resend send failed:', err);
      return NextResponse.json({ error: 'Email delivery failed' }, { status: 500 });
    }
    return NextResponse.json({ ok: true, skipped: true }, { status: 200 });
  }
}
