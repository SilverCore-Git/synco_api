import { Prisma } from '@prisma/client';
import type { Db } from './conversationDeps.js';
import { checkLegacyPatch, type LegacyPatchBody, type RegimeView } from './conversationState.js';

/**
 * PATCH historique `/api/orgs/:orgId/ai/sessions/:sessionId` (aiSessions.ts), écrit par
 * `updateMany` CONDITIONNÉ à l'état lu (07 §4) : sans cela, un appareil resté en local pouvait
 * écraser `messages` / `status` / `encryptionScheme` d'une conversation qu'un autre appareil
 * venait de basculer vers le runtime (lecture périmée). Toute écriture d'état incrémente `rev`
 * pour qu'un worker ne réécrive jamais par-dessus (son `baseRev` devient périmé).
 */

export interface LegacyPatchExisting extends RegimeView {
    id: string;
}

export type LegacyPatchOutcome =
    | { ok: true }
    | { ok: false; status: 400 | 409; error: string };

export async function applyLegacyPatch(
    db: Db,
    existing: LegacyPatchExisting,
    body: LegacyPatchBody,
): Promise<LegacyPatchOutcome> {
    const refusal = checkLegacyPatch(existing, body);
    if (refusal) return { ok: false, status: refusal.status, error: refusal.error };

    const touchesState = body.messages !== undefined || body.status !== undefined || body.pendingToolCall !== undefined;
    const data: Prisma.AiChatSessionUpdateManyMutationInput = {};
    if (body.title !== undefined) data.title = body.title as string;
    if (body.messages !== undefined) data.messages = JSON.stringify(body.messages);
    if (body.status !== undefined) data.status = body.status as string;
    if (body.pendingToolCall !== undefined) {
        data.pendingToolCall = body.pendingToolCall === null ? Prisma.DbNull : (body.pendingToolCall as Prisma.InputJsonValue);
    }
    if (!existing.encryptionScheme && body.encryptionScheme !== undefined) {
        data.encryptionScheme = body.encryptionScheme as string | null;
    }
    if (touchesState) data.rev = { increment: 1 };

    const written = await db.aiChatSession.updateMany({
        where: {
            id: existing.id,
            // le schéma n'a pas changé depuis la lecture (jamais d'écriture sur un schéma périmé)
            encryptionScheme: existing.encryptionScheme,
            // l'état d'une conversation n'est jamais écrit par le PATCH si elle est passée au runtime
            ...(touchesState ? { OR: [{ regime: null }, { regime: { not: 'runtime' } }] } : {}),
        },
        data,
    });
    if (written.count === 1) return { ok: true };

    const now = await db.aiChatSession.findUnique({ where: { id: existing.id }, select: { regime: true } });
    if (now?.regime === 'runtime' && touchesState) return { ok: false, status: 409, error: 'runtime_owned' };
    return { ok: false, status: 409, error: 'session_conflict' };
}
