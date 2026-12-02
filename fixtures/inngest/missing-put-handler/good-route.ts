import { serve } from 'inngest/next';
import { inngest } from '@/inngest/client';
import { notifySignup } from '@/inngest/functions';

export const { GET, POST, PUT } = serve({
  client: inngest,
  functions: [notifySignup],
});
