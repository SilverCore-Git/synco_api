import type { StoredMessage } from '../types.js';

export type NormalizedEvent =
    | { type: 'text'; delta: string }
    | { type: 'tool_call'; id: string; name: string; argsJson: string }
    | { type: 'done'; finishReason: 'stop' | 'tool_calls' | 'length' | string };

export interface ToolManifestEntry {
    name: string;
    description: string;
    /** JSON Schema (issu de z.toJSONSchema côté toolRegistry). */
    parameters: any;
}

export interface CreateCompletionParams {
    apiKey: string;
    modelId: string;
    systemPrompt: string;
    messages: StoredMessage[];
    tools: ToolManifestEntry[];
}

export interface ProviderAdapter {
    createCompletion(params: CreateCompletionParams): AsyncGenerator<NormalizedEvent>;
}
