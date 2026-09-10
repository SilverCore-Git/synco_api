import { prisma } from '@/lib/prisma.js';
import getPermission from '@/utils/getPermission.js';
import { Router, Request, Response } from 'express';

const router = Router({ mergeParams: true });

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
        const sessionId = req.params.sessionId;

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

        let messages: any[] = [];
        try {
            const parsed = JSON.parse(session.messages);
            if (Array.isArray(parsed)) messages = parsed;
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
        const { title, messages, encryptionScheme } = req.body;

        const session = await prisma.aiChatSession.create({
            data: {
                title: title || 'Nouvelle session',
                messages: JSON.stringify(messages || []),
                encryptionScheme: encryptionScheme ?? null,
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
        const sessionId = req.params.sessionId;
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
        if (existing.encryptionScheme && encryptionScheme !== undefined && encryptionScheme !== existing.encryptionScheme) {
            res.status(400).json({ error: 'encryptionScheme ne peut pas être modifié une fois défini' });
            return;
        }

        const dataToUpdate: any = {};
        if (title !== undefined) dataToUpdate.title = title;
        if (messages !== undefined) dataToUpdate.messages = JSON.stringify(messages);
        if (status !== undefined) dataToUpdate.status = status;
        if (pendingToolCall !== undefined) dataToUpdate.pendingToolCall = pendingToolCall;
        if (!existing.encryptionScheme && encryptionScheme !== undefined) dataToUpdate.encryptionScheme = encryptionScheme;

        const updated = await prisma.aiChatSession.update({
            where: { id: sessionId },
            data: dataToUpdate
        });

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
        const sessionId = req.params.sessionId;

        // Verify ownership
        const existing = await prisma.aiChatSession.findFirst({
            where: { id: sessionId, userId, orgId }
        });

        if (!existing) {
            res.status(404).json({ error: 'Session introuvable' });
            return;
        }

        await prisma.aiChatSession.delete({
            where: { id: sessionId }
        });

        res.json({ success: true });
    } catch (error) {
        res.status(500).json({ error: 'Erreur lors de la suppression de la session' });
    }
});

export default router;
