import { z } from 'zod';
import { router, protectedProcedure } from '../trpc';
import { licenses } from '@app/db/schema';

const uploadThingUrl = z.string().url().refine((val) => {
  const host = new URL(val).hostname;
  return host === 'utfs.io' || host.endsWith('.ufs.sh');
}, 'Must be an UploadThing URL');

export const licenseRouter = router({
  attachDocument: protectedProcedure
    .input(z.object({ licenseId: z.string(), documentUrl: uploadThingUrl }))
    .mutation(async ({ ctx, input }) => {
      return ctx.db.insert(licenses).values({
        id: input.licenseId,
        documentUrl: input.documentUrl,
      });
    }),
});
