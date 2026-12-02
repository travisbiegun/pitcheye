import Stripe from 'stripe';
import { NextResponse } from 'next/server';
import { eq } from 'drizzle-orm';
import { getDb } from '@app/db';
import { orders } from '@app/db/schema';

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY!);

export async function POST(req: Request) {
  const rawBody = await req.text();
  const sig = req.headers.get('stripe-signature')!;
  const event = stripe.webhooks.constructEvent(rawBody, sig, process.env.STRIPE_WEBHOOK_SECRET!);
  if (event.type === 'checkout.session.completed') {
    // WARN: verified signature, but UPDATE lacks lifecycle/status predicate for idempotency
    await getDb()
      .update(orders)
      .set({ status: 'paid' })
      .where(eq(orders.id, (event.data.object as any).metadata.orderId));
  }
  return NextResponse.json({ received: true });
}
