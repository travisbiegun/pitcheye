import { NextResponse } from 'next/server';
import { eq } from 'drizzle-orm';
import { getDb } from '@app/db';
import { orders } from '@app/db/schema';

export async function POST(req: Request) {
  const event = await req.json();
  if (event.type === 'checkout.session.completed') {
    await getDb()
      .update(orders)
      .set({ status: 'paid' })
      .where(eq(orders.id, event.data.object.metadata.orderId));
  }
  return NextResponse.json({ received: true });
}
