import type { StoredMessage, UsageInfo } from '../types.js';

export type { UsageInfo };

export type NormalizedEvent =
    | { type: 'text'; delta: string }
    | { type: 'thinking'; delta: string }
    | { type: 'tool_call'; id: string; name: string; argsJson: string }
    | { type: 'usage' } & UsageInfo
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
    /** Effort de raisonnement choisi ; ignoré par les adaptateurs qui ne le transmettent pas. */
    reasoningEffort?: 'low' | 'medium' | 'high';
    /** En-têtes de chaque réponse du fournisseur (limites relevées, `providerAccount.ts`) ; ne doit jamais lever. */
    onResponse?: (headers: Headers) => void;
}

export interface ProviderAdapter {
    createCompletion(params: CreateCompletionParams): AsyncGenerator<NormalizedEvent>;
}
