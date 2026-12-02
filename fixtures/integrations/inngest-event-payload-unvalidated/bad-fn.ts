import { inngest } from './client';

export const processOnboarding = inngest.createFunction(
  { id: 'process-onboarding', retries: 3, idempotency: 'event.data.userId' },
  { event: 'app/onboarding.started' },
  async ({ event, step }) => {
    const email = event.data.email;
    await step.run('log-start', async () => ({ email }));
  }
);
