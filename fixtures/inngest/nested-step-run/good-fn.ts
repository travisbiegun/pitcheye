import { inngest } from './client';

export const syncMeetings = inngest.createFunction(
  { id: 'sync-meetings', retries: 2 },
  { event: 'app/meetings.sync' },
  async ({ step }) => {
    const feeds = await step.run('fetch-feeds', async () => ({ count: 10 }));
    await step.run('save-batch', async () => ({ saved: feeds.count }));
  }
);
