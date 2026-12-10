export type ToolCallStatus = 'pending' | 'accepted' | 'rejected' | 'executing' | 'done' | 'error';

export interface StoredToolCall {
    id: string;
    name: string;
    arguments: any;
    category: 'server' | 'client';
    mutating: boolean;
    status: ToolCallStatus;
}

export interface UsageInfo {
    promptTokens?: number;
    completionTokens?: number;
    totalTokens?: number;
    reasoningTokens?: number;
}

export interface StoredMessage {
    id: string;
    role: 'user' | 'assistant' | 'tool';
    content: string | null;
    toolCalls?: StoredToolCall[];
    toolCallId?: string;
    toolResult?: any;
    createdAt: string;
    /** Raisonnement accumulé du modèle pour ce message, quand le fournisseur l'expose. */
    thinking?: string;
    usage?: UsageInfo;
    /** Pièces jointes d'un message de l'utilisateur (15 §3.2) : références et extrait de MP, comptés pour le prompt. */
    attachments?: { contextRefs?: Array<{ kind?: unknown; id?: unknown }>; dmExcerpt?: unknown };
}

export interface PendingToolCall {
    id: string;
    name: string;
    args: any;
    category: 'server' | 'client';
    mutating: boolean;
    interactive: boolean;
}

export type SessionStatus = 'idle' | 'awaiting_confirmation' | 'awaiting_client_tool';

/** Événements envoyés au frontend en SSE (une ligne `data: <json>` par événement). */
export type WireEvent =
    | { type: 'session'; sessionId: string }
    | { type: 'text'; delta: string }
    | { type: 'thinking'; delta: string }
    | { type: 'usage' } & UsageInfo
    | { type: 'tool_call_result'; toolCallId: string; name: string; args?: any; mutating: false; result: any }
    | { type: 'tool_call_pending'; toolCallId: string; name: string; args: any }
    | { type: 'tool_call_client_required'; toolCallId: string; name: string; args: any; mutating: boolean; interactive: boolean }
    | { type: 'done'; sessionId: string }
    | { type: 'error'; error: string };
