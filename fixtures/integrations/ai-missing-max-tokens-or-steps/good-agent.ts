import { generateText } from 'ai';

export async function runSupportAgent(prompt: string, tools: Record<string, unknown>) {
  return generateText({
    model: 'gpt-5' as any,
    prompt,
    tools: tools as any,
    maxSteps: 5,
    maxOutputTokens: 1024,
  } as any);
}
