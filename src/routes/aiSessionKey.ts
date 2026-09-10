import { prisma } from '@/lib/prisma.js';
import { Router, Request, Response } from 'express';

const router = Router({ mergeParams: true });

// Check permissions middleware (must be called after authMiddleware) — mirrors aiSessions.ts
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

        (req as any).memberUserId = userId;
        (req as any).memberOrgId = orgId;
        next();
    } catch (e) {
        res.status(500).json({ error: 'Internal Server Error' });
    }
};

router.use(checkOrgMember);

// GET /api/orgs/:orgId/ai/key -> the caller's own encrypted AiSessionKey (latest version), or 404
// if none has been provisioned yet (signal to the frontend to bootstrap/request one).
router.get('/', async (req: Request, res: Response): Promise<void> => {
    try {
        const userId = (req as any).memberUserId;
        const orgId = (req as any).memberOrgId;

        const key = await prisma.aiSessionKey.findFirst({
            where: { orgId, userId },
            orderBy: { version: 'desc' }
        });

        if (!key) {
            res.status(404).json({ error: 'Key not found' });
            return;
        }

        res.json(key);
    } catch (error) {
        console.error('GET AiSessionKey Error:', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// POST /api/orgs/:orgId/ai/key -> create/update the caller's own AiSessionKey row, or — if
// targetUserId is given — write a copy for another org member (key sharing with a new member).
// The raw symmetric key is never seen by synco_api: `encryptedKey` arrives already RSA-OAEP
// encrypted for the recipient's public key, produced client-side.
router.post('/', async (req: Request, res: Response): Promise<void> => {
    try {
        const userId = (req as any).memberUserId;
        const orgId = (req as any).memberOrgId;
        const { encryptedKey, version, targetUserId } = req.body;

        if (!encryptedKey || typeof encryptedKey !== 'string') {
            res.status(400).json({ error: 'Invalid payload' });
            return;
        }

        const recipientId = targetUserId ? String(targetUserId) : userId;

        if (recipientId !== userId) {
            // Sharing with another member: the distributor must already hold a key for this org
            // themselves (proves legitimate E2EE access), mirroring distribute-thread-keys' checks.
            const distributorKey = await prisma.aiSessionKey.findFirst({ where: { orgId, userId } });
            if (!distributorKey) {
                res.status(403).json({ error: "Vous n'avez pas encore de clé pour cette organisation." });
                return;
            }

            const targetMember = await prisma.orgMember.findUnique({
                where: { organizationId_userId: { organizationId: orgId, userId: recipientId } }
            });
            if (!targetMember) {
                res.status(403).json({ error: "L'utilisateur cible n'est pas membre de cette organisation." });
                return;
            }
        }

        const keyVersion = typeof version === 'number' ? version : 1;

        const key = await prisma.aiSessionKey.upsert({
            where: { orgId_userId_version: { orgId, userId: recipientId, version: keyVersion } },
            update: { encryptedKey },
            create: { orgId, userId: recipientId, version: keyVersion, encryptedKey }
        });

        res.status(201).json(key);
    } catch (error) {
        console.error('POST AiSessionKey Error:', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

export default router;
