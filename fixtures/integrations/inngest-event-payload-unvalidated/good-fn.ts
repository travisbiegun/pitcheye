import { z } from 'zod';
import { inngest } from './client';

const OnboardingEventSchema = z.object({
  userId: z.string().min(1),
  email: z.string().email(),
});

export const processOnboarding = inngest.createFunction(
  { id: 'process-onboarding', retries: 3, idempotency: 'event.data.userId' },
  { event: 'app/onboarding.started' },
  async ({ event, step }) => {
    const parsed = OnboardingEventSchema.parse(event.data);
    await step.run('log-start', async () => ({ email: parsed.email }));
  }
);
