import { inngest } from './client';
import { getDb } from '@app/db';
import { notifications } from '@app/db/schema';

export const notifySignup = inngest.createFunction(
  { id: 'notify-signup', retries: 3 },
  { event: 'app/user.created' },
  async ({ event, step }) => {
    // BUG: DB write outside step.run() duplicates on every replay
    await getDb().insert(notifications).values({ userId: event.data.userId });
    await step.sleep('wait-1h', '1h');
    await step.run('send-email', async () => fetch('https://api.resend.com/emails'));
  }
);
