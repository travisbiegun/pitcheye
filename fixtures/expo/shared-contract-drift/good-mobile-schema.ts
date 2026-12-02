import { CreateListingInputSchema, type CreateListingInput } from '@app/shared/schemas/listing';

export function validateMobileListingDraft(raw: unknown): CreateListingInput {
  return CreateListingInputSchema.parse(raw);
}
