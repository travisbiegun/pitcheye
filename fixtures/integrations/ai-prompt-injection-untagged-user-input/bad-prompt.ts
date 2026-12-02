import { generateText } from 'ai';

export async function summarizeListing(userBio: string) {
  return generateText({
    model: 'gpt-5' as any,
    system: `You are a compliance reviewer. Review this operator bio: ${userBio}`,
    prompt: 'Return JSON pass/fail.',
    maxOutputTokens: 512,
  } as any);
}
