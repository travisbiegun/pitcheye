import Stripe from 'stripe';
import { auth } from '@clerk/nextjs/server';
import { NextResponse } from 'next/server';

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY!);
const PLAN_PRICE_CENTS = 2900;

export async function createCheckoutSession() {
  const { userId } = await auth();
  if (!userId) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  const session = await stripe.checkout.sessions.create({
    mode: 'payment',
    line_items: [
      {
        price_data: {
          currency: 'usd',
          unit_amount: PLAN_PRICE_CENTS,
          product_data: { name: 'Pro Plan' },
        },
        quantity: 1,
      },
    ],
    success_url: 'https://www.example.com/success',
    cancel_url: 'https://www.example.com/cancel',
  });
  return NextResponse.json({ url: session.url });
}
