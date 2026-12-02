import { inngest } from './client';
import Stripe from 'stripe';

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY!);

export const chargeInvoice = inngest.createFunction(
  { id: 'charge-invoice', retries: 3, idempotency: 'event.data.invoiceId' },
  { event: 'billing/invoice.due' },
  async ({ event, step }) => {
    await step.run('charge', async () => stripe.invoices.pay(event.data.invoiceId));
  }
);
