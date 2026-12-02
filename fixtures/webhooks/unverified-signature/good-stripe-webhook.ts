import Stripe from 'stripe';
import { NextResponse } from 'next/server';
import { and, eq } from 'drizzle-orm';
import { getDb } from '@app/db';
import { orders } from '@app/db/schema';

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY!);

export async function POST(req: Request) {
  const rawBody = await req.text();
  const sig = req.headers.get('stripe-signature');
  if (!sig) return NextResponse.json({ error: 'Missing signature' }, { status: 400 });
  const event = stripe.webhooks.constructEvent(rawBody, sig, process.env.STRIPE_WEBHOOK_SECRET!);
  if (event.type === 'checkout.session.completed') {
    await getDb()
      .update(orders)
      .set({ status: 'paid' })
      .where(and(eq(orders.id, (event.data.object as any).metadata.orderId), eq(orders.status, 'pending')));
  }
  return NextResponse.json({ received: true });
}
