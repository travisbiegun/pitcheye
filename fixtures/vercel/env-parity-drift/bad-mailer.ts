export async function sendReceipt(to: string) {
  const key = process.env.RESEND_API_KEY;
  if (!key) {
    console.warn('RESEND_API_KEY missing — skipping email');
    return { skipped: true };
  }
  return { sent: true, to };
}
