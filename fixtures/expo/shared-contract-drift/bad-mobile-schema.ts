import { z } from 'zod';

// BUG: re-declares core domain DTO locally in apps/mobile instead of importing from @app/shared
export const CreateListingInputSchema = z.object({
  title: z.string().min(3),
  monthlyRentCents: z.number().int().positive(),
  city: z.string(),
  state: z.string().length(2),
});

export type CreateListingInput = z.infer<typeof CreateListingInputSchema>;
