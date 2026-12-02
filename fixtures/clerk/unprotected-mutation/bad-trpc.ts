import { z } from 'zod';
import { router, publicProcedure } from '../trpc';
import { listings } from '@app/db/schema';

export const listingRouter = router({
  create: publicProcedure
    .input(z.object({ title: z.string() }))
    .mutation(async ({ ctx, input }) => {
      return ctx.db.insert(listings).values({ title: input.title }).returning();
    }),
});
