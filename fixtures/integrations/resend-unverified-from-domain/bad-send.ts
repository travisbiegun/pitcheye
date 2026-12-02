import { Resend } from 'resend';

const resend = new Resend(process.env.RESEND_API_KEY!);

export async function sendAlert(to: string) {
  return resend.emails.send({
    from: 'onboarding@resend.dev',
    to,
    subject: 'Alert',
    text: 'Check status.',
  });
}
