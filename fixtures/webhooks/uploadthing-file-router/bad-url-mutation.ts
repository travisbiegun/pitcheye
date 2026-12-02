import { z } from 'zod';
import { router, protectedProcedure } from '../trpc';
import { licenses } from '@app/db/schema';

export const licenseRouter = router({
  attachDocument: protectedProcedure
    .input(z.object({ licenseId: z.string(), documentUrl: z.string().url() }))
    .mutation(async ({ ctx, input }) => {
      return ctx.db.insert(licenses).values({
        id: input.licenseId,
        documentUrl: input.documentUrl,
      });
    }),
});
