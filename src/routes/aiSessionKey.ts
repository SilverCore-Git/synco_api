import { prisma } from '@/lib/prisma.js';
import { Router, Request, Response } from 'express';
import { SIGNATURE_B64_MAX } from '../validators/index.js';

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

// POST /api/orgs/:orgId/ai/key -> create the caller's own AiSessionKey row, or — if
// targetUserId is given — write a copy for another org member (key sharing with a new member).
// The raw symmetric key is never seen by synco_api: `encryptedKey` arrives already sealed
// (`pq1`, or RSA-OAEP before v5) for the recipient's public key, produced client-side.
router.post('/', async (req: Request, res: Response): Promise<void> => {
    try {
        const userId = (req as any).memberUserId;
        const orgId = (req as any).memberOrgId;
        const { encryptedKey, version, targetUserId, commitment, signature } = req.body;

        // Borné : un scellé (`pq1` ou RSA-OAEP) d'une clé AES tient largement en 4 Ko.
        if (!encryptedKey || typeof encryptedKey !== 'string' || encryptedKey.length > 4096) {
            res.status(400).json({ error: 'Invalid payload' });
            return;
        }
        // FC4 §2 : enveloppe optionnelle, bornée si présente.
        if ((commitment !== undefined && (typeof commitment !== 'string' || commitment.length > 200))
            || (signature !== undefined && (typeof signature !== 'string' || signature.length > SIGNATURE_B64_MAX))) {
            res.status(400).json({ error: 'Invalid payload' });
            return;
        }
        // Pas de rotation implémentée : une version libre laissait imposer sa
        // clé à un autre membre en écrivant version 999999, que GET sert en
        // premier (audit QW6).
        if (version !== undefined && version !== 1) {
            res.status(400).json({ error: 'Unsupported key version' });
            return;
        }
        const keyVersion = 1;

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

        // Création uniquement, pour soi comme pour un autre : partager, c'est
        // combler un manque, jamais remplacer la copie existante d'un membre
        // (audit QW6, même classe que QW5 / C7). Le client ne crée sa propre
        // clé qu'après un 404 (bootstrap).
        const created = await prisma.aiSessionKey.createMany({
            data: [{
                orgId, userId: recipientId, version: keyVersion, encryptedKey,
                creatorId: userId, commitment: commitment ?? null, signature: signature ?? null,
            }],
            skipDuplicates: true,
        });
        if (created.count === 0) {
            res.status(409).json({ error: 'Key already exists' });
            return;
        }

        res.status(201).json({ success: true, version: keyVersion });
    } catch (error) {
        console.error('POST AiSessionKey Error:', error);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

export default router;
