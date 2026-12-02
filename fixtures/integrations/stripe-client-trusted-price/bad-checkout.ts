import Stripe from 'stripe';
import { auth } from '@clerk/nextjs/server';
import { NextResponse } from 'next/server';

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY!);

export async function createCheckoutSession(req: Request) {
  const { userId } = await auth();
  if (!userId) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  const body = await req.json();
  const session = await stripe.checkout.sessions.create({
    mode: 'payment',
    line_items: [
      {
        price_data: {
          currency: 'usd',
          unit_amount: body.amount,
          product_data: { name: 'Booking Deposit' },
        },
        quantity: 1,
      },
    ],
    success_url: 'https://www.example.com/success',
    cancel_url: 'https://www.example.com/cancel',
  });
  return NextResponse.json({ url: session.url });
}
