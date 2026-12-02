import { inngest } from './client';

export const syncMeetings = inngest.createFunction(
  { id: 'sync-meetings', retries: 2 },
  { event: 'app/meetings.sync' },
  async ({ step }) => {
    await step.run('fetch-feeds', async () => {
      await step.run('save-batch', async () => ({ saved: 10 }));
    });
  }
);
