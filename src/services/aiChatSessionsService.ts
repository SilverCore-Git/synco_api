import { prisma } from '@/lib/prisma.js';
import type { StoredMessage, PendingToolCall, SessionStatus } from './ai/types.js';
import type { TurnPersistence } from './ai/aiTurnRunner.js';
import { ok, fail, type ServiceResult } from './ai/serviceResult.js';

interface LoadedSession {
    id: string;
    title: string;
    messages: StoredMessage[];
    status: SessionStatus;
    pendingToolCall: PendingToolCall | null;
    encryptionScheme: string | null;
}

function parseMessages(raw: string): StoredMessage[] {
    try {
        const parsed = JSON.parse(raw);
        return Array.isArray(parsed) ? parsed : [];
    } catch {
        return [];
    }
}

function toLoaded(session: any): LoadedSession {
    return {
        id: session.id,
        title: session.title,
        messages: parseMessages(session.messages),
        status: (session.status as SessionStatus) || 'idle',
        pendingToolCall: session.pendingToolCall || null,
        encryptionScheme: session.encryptionScheme ?? null,
    };
}

export async function getOwnedSession(userId: string, orgId: string, sessionId: string): Promise<ServiceResult<LoadedSession>> {
    const session = await prisma.aiChatSession.findFirst({ where: { id: sessionId, userId, orgId } });
    if (!session) return fail(404, 'Session introuvable');
    return ok(toLoaded(session));
}

export async function loadOrCreateSession(userId: string, orgId: string, sessionId?: string): Promise<ServiceResult<LoadedSession>> {
    if (!sessionId) {
        const created = await prisma.aiChatSession.create({
            data: { title: 'Nouvelle session', messages: '[]', userId, orgId },
        });
        return ok(toLoaded(created));
    }
    return getOwnedSession(userId, orgId, sessionId);
}

function deriveTitle(messages: StoredMessage[]): string | undefined {
    const firstUserMsg = messages.find((m) => m.role === 'user' && m.content);
    if (!firstUserMsg?.content) return undefined;
    return firstUserMsg.content.slice(0, 60);
}

export function makePersistence(sessionId: string): TurnPersistence {
    return {
        async persist(update) {
            const existing = await prisma.aiChatSession.findUnique({ where: { id: sessionId } });
            if (!existing) return;

            const current = parseMessages(existing.messages);
            const merged = [...current, ...update.appendMessages];

            const data: any = {
                messages: JSON.stringify(merged),
                status: update.status,
                pendingToolCall: update.pendingToolCall ?? null,
            };

            // Sessions with an encryptionScheme carry only opaque ciphertext in `content` — deriving
            // a title from it would produce an unreadable base64 excerpt. The browser handles the
            // title for those via an explicit PATCH instead (see PATCH /:sessionId).
            if (existing.title === 'Nouvelle session' && !existing.encryptionScheme) {
                const derived = deriveTitle(merged);
                if (derived) data.title = derived;
            }

            await prisma.aiChatSession.update({ where: { id: sessionId }, data });
        },
    };
}
