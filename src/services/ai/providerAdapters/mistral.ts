import { createOpenAiAdapter } from './openai.js';
import type { ProviderAdapter } from './types.js';

/** Mistral's chat completions API speaks the same wire format as OpenAI, tools included. */
export function createMistralAdapter(): ProviderAdapter {
    return createOpenAiAdapter('https://api.mistral.ai/v1/chat/completions');
}
