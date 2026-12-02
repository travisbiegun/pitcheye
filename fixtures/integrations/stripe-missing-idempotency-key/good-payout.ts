import Stripe from 'stripe';

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY!);

export async function transferToOperator(payoutId: string, accountId: string, amountCents: number) {
  return stripe.transfers.create(
    {
      amount: amountCents,
      currency: 'usd',
      destination: accountId,
    },
    { idempotencyKey: `payout-${payoutId}` }
  );
}
