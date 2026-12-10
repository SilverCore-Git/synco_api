import { prisma } from '@/lib/prisma.js';
import { Router, Request, Response } from 'express';
import { canChangeEncryptionScheme, checkConvContent } from '@/services/aiRuntime/conversationState.js';
import { applyLegacyPatch } from '@/services/aiRuntime/conversationLegacyPatch.js';
import { exitRuntimeRegime } from '@/services/aiRuntime/conversationLifecycle.js';
import { defaultConversationDeps } from '@/services/aiRuntime/conversationDeps.js';
import { makeCtx } from '@/services/aiRuntime/conversationResult.js';

const router = Router({ mergeParams: true });

function isE2eeBlob(v: unknown): v is { isE2EE: true } {
    return typeof v === 'object' && v !== null && !Array.isArray(v) && (v as { isE2EE?: unknown }).isE2EE === true;
}

// Check permissions middleware (must be called after authMiddleware)
const checkOrgMember = async (req: Request, res: Response, next: Function) => {
    try {
        const userId = req.user!.sub;
        const orgId = String(req.params.orgId);

        const member = await prisma.orgMember.findUnique({
            where: {
                organizationId_userId: {
                    userId: userId,
                    organizationId: orgId
                }
            }
        });

        if (!member) {
            res.status(403).json({ error: 'Non autorisé' });
            return;
        }

        const orgInfo = await prisma.organization.findUnique({
            where: { id: orgId },
            select: { features: true }
        });

        const features = (orgInfo?.features as string[]) || [];
        if (!features.includes('ai')) {
            res.status(403).json({ error: "Le module Synco AI n'est pas inclus dans l'abonnement de cette organisation." });
            return;
        }
        
        // Pass userId and orgId down for convenience
        (req as any).memberUserId = userId;
        (req as any).memberOrgId = orgId;
        next();
    } catch (e) {
        res.status(500).json({ error: 'Internal Server Error' });
    }
};

// Apply middleware
router.use(checkOrgMember);

// GET /api/orgs/:orgId/ai/sessions -> Get all sessions
router.get('/', async (req: Request, res: Response): Promise<void> => {
    try {
        const userId = (req as any).memberUserId;
        const orgId = (req as any).memberOrgId;

        const sessions = await prisma.aiChatSession.findMany({
            where: {
                userId,
                orgId
            },
            orderBy: {
                updatedAt: 'desc'
            }
        });

        res.json(sessions.map(s => ({
            id: s.id,
            title: s.title,
            encryptionScheme: s.encryptionScheme,
            // Refonte Synco AI (docs/plan/07 §4, 08) : régime et état, sans contenu.
            regime: s.regime,
            status: s.status,
            runtimeId: s.runtimeId,
            rev: s.rev,
            lastErrorCode: s.lastErrorCode,
            awaitingKey: s.awaitingKey,
            statusChangedAt: s.statusChangedAt,
            createdAt: s.createdAt,
            updatedAt: s.updatedAt
        })));
    } catch (error) {
        res.status(500).json({ error: 'Erreur lors de la récupération des sessions' });
    }
});

// GET /api/orgs/:orgId/ai/sessions/:sessionId -> Get one session with messages
router.get('/:sessionId', async (req: Request, res: Response): Promise<void> => {
    try {
        const userId = (req as any).memberUserId;
        const orgId = (req as any).memberOrgId;
        const sessionId = String(req.params.sessionId);

        const session = await prisma.aiChatSession.findFirst({
            where: {
                id: sessionId,
                userId,
                orgId
            }
        });

        if (!session) {
            res.status(404).json({ error: 'Session introuvable' });
            return;
        }

        let messages: unknown = [];
        try {
            const parsed: unknown = JSON.parse(session.messages);
            if (Array.isArray(parsed)) messages = parsed;
            // Blob E2EE du régime `client` (enveloppe chiffrée par l'appareil) : rendu tel quel, le
            // serveur ne le lit pas. Sans lui l'historique reviendrait vide.
            else if (isE2eeBlob(parsed)) messages = parsed;
        } catch { /* messages reste [] */ }

        res.json({ ...session, messages });
    } catch (error) {
        res.status(500).json({ error: 'Erreur lors de la récupération de la session' });
    }
});

// POST /api/orgs/:orgId/ai/sessions -> Create a session
router.post('/', async (req: Request, res: Response): Promise<void> => {
    try {
        const userId = (req as any).memberUserId;
        const orgId = (req as any).memberOrgId;
        const { title, messages, encryptionScheme, regime } = req.body;

        // null → * limité aux schémas connus ; le régime runtime ne s'obtient que par la bascule.
        if (encryptionScheme != null && !canChangeEncryptionScheme(null, encryptionScheme, false)) {
            res.status(400).json({ error: 'encryptionScheme inconnu' });
            return;
        }
        const contentError = checkConvContent(encryptionScheme ?? null, { messages, title });
        if (contentError) {
            res.status(400).json({ error: contentError });
            return;
        }
        if (regime !== undefined && regime !== null && regime !== 'client' && regime !== 'server') {
            res.status(400).json({ error: 'regime invalide' });
            return;
        }

        const session = await prisma.aiChatSession.create({
            data: {
                title: title || 'Nouvelle session',
                messages: JSON.stringify(messages || []),
                encryptionScheme: encryptionScheme ?? null,
                regime: regime ?? null,
                userId,
                orgId
            }
        });

        res.status(201).json({ ...session, messages: messages || [] });
    } catch (error) {
        res.status(500).json({ error: 'Erreur lors de la création de la session' });
    }
});

// PATCH /api/orgs/:orgId/ai/sessions/:sessionId -> Update a session (messages, title, or agent-loop state)
// status/pendingToolCall existent pour les appelants qui pilotent leur propre boucle d'agent en
// externe (ex: la passerelle Synco AI Gateway auto-hébergée) et doivent persister la même machine
// à états qu'AiTurnRunner gère nativement en interne (idle / awaiting_confirmation / awaiting_client_tool).
router.patch('/:sessionId', async (req: Request, res: Response): Promise<void> => {
    try {
        const userId = (req as any).memberUserId;
        const orgId = (req as any).memberOrgId;
        const sessionId = String(req.params.sessionId);
        const { title, messages, status, pendingToolCall, encryptionScheme } = req.body;

        // Verify ownership
        const existing = await prisma.aiChatSession.findFirst({
            where: { id: sessionId, userId, orgId }
        });

        if (!existing) {
            res.status(404).json({ error: 'Session introuvable' });
            return;
        }

        // Once a session is flagged E2EE (gateway provider), the scheme can never be cleared or
        // changed by a later PATCH — prevents an accidental/malicious downgrade back to plaintext.
        // Refonte Synco AI : en régime runtime, seul le runtime écrit messages/status/pendingToolCall
        // (409 runtime_owned, docs/plan/03 §6.2) ; null → * limité aux schémas connus ; écriture
        // conditionnée à l'état lu (une bascule concurrente vers le runtime gagne → 409).
        const outcome = await applyLegacyPatch(prisma, existing, { title, messages, status, pendingToolCall, encryptionScheme });
        if (!outcome.ok) {
            res.status(outcome.status).json({ error: outcome.error });
            return;
        }

        const updated = await prisma.aiChatSession.findUniqueOrThrow({ where: { id: sessionId } });

        res.json({ ...updated, messages: messages !== undefined ? messages : JSON.parse(updated.messages) });
    } catch (error) {
        res.status(500).json({ error: 'Erreur lors de la mise à jour de la session' });
    }
});

// DELETE /api/orgs/:orgId/ai/sessions/:sessionId -> Delete a session
router.delete('/:sessionId', async (req: Request, res: Response): Promise<void> => {
    try {
        const userId = (req as any).memberUserId;
        const orgId = (req as any).memberOrgId;
        const sessionId = String(req.params.sessionId);

        // Verify ownership
        const existing = await prisma.aiChatSession.findFirst({
            where: { id: sessionId, userId, orgId }
        });

        if (!existing) {
            res.status(404).json({ error: 'Session introuvable' });
            return;
        }

        // Régime runtime : l'autorisation est révoquée, le bail clos et le runtime notifié AVANT
        // la suppression (sinon il apprendrait la disparition par un échec d'écriture).
        if (existing.regime === 'runtime') {
            await exitRuntimeRegime(await makeCtx(defaultConversationDeps), sessionId, 'session_deleted', 'user');
        }
        // L'entrée `conv` d'une délégation n'a pas de clé étrangère vers la conversation.
        await prisma.aiRuntimeDelegationEntry.deleteMany({ where: { kind: 'conv', ref: sessionId } });

        await prisma.aiChatSession.delete({
            where: { id: sessionId }
        });

        res.json({ success: true });
    } catch (error) {
        res.status(500).json({ error: 'Erreur lors de la suppression de la session' });
    }
});

export default router;
