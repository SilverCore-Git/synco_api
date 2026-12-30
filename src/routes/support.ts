import { Router, Request, Response } from 'express';
import { z } from 'zod';
import { SIGNATURE_B64_MAX, signatureB64 } from '../validators/index.js';
import { prisma } from '@/lib/prisma.js';
import { io } from '@/websocket/ws.js';
import { SUPER_ADMIN_ID } from '@/config/admin.config.js';
import {
    broadcastEvent, broadcastTicketUpdated, closeOwnTicket, deleteSupportTicketNotifications, getSupportRole, getSupportStaffIds, isSupportStaff,
    listOwnTickets, loadTicket, recordEvent, recordSupportPlanOutput, reopenOwnTicket, toClientDTO, toEventDTO, toStaffDTO,
    ticketWithRelationsInclude, userLiteSelect, type SupportRole, type TicketWithRelations,
} from '@/services/supportService.js';
import { createAndSendNotification } from '@/services/notificationService.js';
import type { Prisma, SupportTicketPriority, SupportTicketStatus } from '@prisma/client';
import { allowedCopies, excludedFromNewKeys } from '@/services/keyRotation/newKeyRecipients.js';
import { isPqStaffKey, staffKeyRecipients, staffKeySignedBytes, staffKeyUpgradeDue } from '@/services/supportStaffKeyPolicy.js';
import { verifyIdentitySignature } from '@/utils/identitySig.js';
import { migrationOpen } from '@/utils/e2eeMigration.js';
import { supportMessageInclude, toSupportMessageDTO } from '@/services/supportMessageDto.js';

/**
 * SAV intégré — routes REST (vibe/features/SUPPORT_FEATURE.md §5).
 *
 * Deux publics bien séparés :
 * - le client (créateur du ticket) : ne voit jamais le canal INTERNAL, les
 *   tags, ni la fiche complète du demandeur — la projection de DTO se fait
 *   ICI, côté serveur, jamais seulement côté front (§1 "Visibilité").
 * - l'équipe support (super-admin + AdminGrant + ModeratorGrant) : routes
 *   sous supportMiddleware, montées séparément dans index.ts.
 */

const router = Router();

// ---------------------------------------------------------------------------
// Schémas
// ---------------------------------------------------------------------------

// Bornes de §5 : encryptedKey ≤ 4096, commitment ≤ 200, signature ECDSA ou ML-DSA-87 (E2EE v5).
const keyInSchema = z.object({
    encryptedKey: z.string().min(1).max(4096),
    commitment: z.string().max(200).optional(),
    signature: signatureB64.optional(),
});

const staffKeyInSchema = keyInSchema.extend({
    staffKeyVersion: z.number().int().positive(),
});

const firstMessageSchema = z.object({
    content: z.string().min(1).max(20000),
    nonce: z.string().min(1).max(200),
    iv: z.string().max(200).optional(),
});

const createTicketSchema = z.object({
    id: z.string().uuid(),
    titleCipher: z.string().max(20000).optional(),
    titleIv: z.string().max(200).optional(),
    organizationId: z.string().min(1).max(64).optional(),
    keys: z.object({
        creator: keyInSchema,
        staff: staffKeyInSchema,
    }),
    firstMessage: firstMessageSchema,
}).strict();

const patchTicketSchema = z.object({
    priority: z.enum(['LOW', 'NORMAL', 'HIGH', 'URGENT']).optional(),
    status: z.enum(['PENDING', 'IN_PROGRESS', 'WAITING_CUSTOMER', 'RESOLVED', 'CLOSED']).optional(),
}).strict();

const claimSchema = z.object({
    priority: z.enum(['LOW', 'NORMAL', 'HIGH', 'URGENT']),
    internalKey: staffKeyInSchema.optional(),
}).strict();

const transferSchema = z.object({ toUserId: z.string().min(1).max(64) }).strict();

const tagsSchema = z.object({ tagIds: z.array(z.string().min(1).max(64)).max(50) }).strict();

const createTagSchema = z.object({
    name: z.string().min(1).max(60),
    color: z.string().regex(/^#[0-9a-fA-F]{6}$/),
}).strict();

const updateTagSchema = createTagSchema.partial().strict();

// ---------------------------------------------------------------------------
// Rôle
// ---------------------------------------------------------------------------

router.get('/me', async (req: Request, res: Response): Promise<void> => {
    const userId = req.user!.sub;
    const role: SupportRole = await getSupportRole(userId);
    res.json({ userId, role });
});

// ---------------------------------------------------------------------------
// Clé d'équipe (§5 "Clé d'équipe") — lecture ouverte à tout utilisateur pour
// `GET /staff-key` (il en a besoin pour chiffrer la copie "staff" à la
// création d'un ticket) ; tout le reste réservé à l'équipe.
// ---------------------------------------------------------------------------

router.get('/staff-key', async (req: Request, res: Response): Promise<void> => {
    const current = await prisma.supportStaffKey.findFirst({ orderBy: { version: 'desc' } });
    if (!current) {
        res.json(null);
        return;
    }
    const signer = await prisma.user.findUnique({ where: { id: current.signerId }, select: { publicSignKey: true } });
    res.json({
        version: current.version,
        publicKey: current.publicKey,
        signature: current.signature,
        signerId: current.signerId,
        signerPublicSignKey: signer?.publicSignKey ?? null,
        // Seul le super-admin peut agir : nouvelle version ML-KEM à créer (E2EE v5, D14).
        ...(req.user!.sub === SUPER_ADMIN_ID ? { upgradeDue: await staffKeyUpgradeDue(prisma, await getSupportStaffIds(), current) } : {}),
    });
});

const resignStaffKeySchema = z.object({
    signatures: z.array(z.object({ version: z.number().int().positive(), signature: z.string().min(1).max(SIGNATURE_B64_MAX) })).min(1).max(100),
}).strict();

// Après un renouvellement de l'identité du super-admin, les versions existantes restent signées par son ancienne clé :
// un nouvel appareil ne pourrait plus les vérifier. Il les signe à nouveau ; les clés d'équipe ne changent pas.
router.put('/staff-key/signatures', async (req: Request, res: Response): Promise<void> => {
    try {
        const userId = req.user!.sub;
        if (userId !== SUPER_ADMIN_ID) { res.status(403).json({ error: "Seul le super-admin peut signer la clé d'équipe." }); return; }
        const parsed = resignStaffKeySchema.safeParse(req.body);
        if (!parsed.success) { res.status(400).json({ error: 'Payload invalide' }); return; }
        const { signatures } = parsed.data;
        const [signer, rows] = await Promise.all([
            prisma.user.findUnique({ where: { id: userId }, select: { publicSignKey: true } }),
            prisma.supportStaffKey.findMany({ where: { version: { in: signatures.map((s) => s.version) }, signerId: userId } }),
        ]);
        const keys = new Map(rows.map((r) => [r.version, r.publicKey]));
        for (const s of signatures) {
            const bytes = keys.has(s.version) ? staffKeySignedBytes(s.version, keys.get(s.version)!) : null;
            if (!bytes || !signer?.publicSignKey || !(await verifyIdentitySignature(signer.publicSignKey, s.signature, bytes, 'supportStaffKey'))) {
                res.status(400).json({ error: 'Signature invalide.', version: s.version });
                return;
            }
        }
        await prisma.$transaction(signatures.map((s) => prisma.supportStaffKey.update({ where: { version: s.version }, data: { signature: s.signature } })));
        res.json({ success: true });
    } catch (error) {
        console.error("[SUPPORT] Erreur signature de la clé d'équipe:", error);
        res.status(500).json({ error: 'Erreur interne' });
    }
});

router.get('/staff-key/versions', async (req: Request, res: Response): Promise<void> => {
    if (!(await isSupportStaff(req.user!.sub))) {
        res.status(403).json({ error: "Accès refusé : réservé à l'équipe support." });
        return;
    }
    const versions = await prisma.supportStaffKey.findMany({ orderBy: { version: 'desc' } });
    const signerIds = [...new Set(versions.map((v) => v.signerId))];
    const signers = await prisma.user.findMany({ where: { id: { in: signerIds } }, select: { id: true, publicSignKey: true } });
    const signerMap = new Map(signers.map((s) => [s.id, s.publicSignKey]));
    res.json(versions.map((v) => ({
        version: v.version,
        publicKey: v.publicKey,
        signature: v.signature,
        signerId: v.signerId,
        signerPublicSignKey: signerMap.get(v.signerId) ?? null,
    })));
});

router.get('/staff-key/shares', async (req: Request, res: Response): Promise<void> => {
    const userId = req.user!.sub;
    if (!(await isSupportStaff(userId))) {
        res.status(403).json({ error: "Accès refusé : réservé à l'équipe support." });
        return;
    }
    const shares = await prisma.supportStaffKeyShare.findMany({
        where: { userId },
        select: { version: true, encryptedPrivateKey: true },
        orderBy: { version: 'asc' },
    });
    res.json(shares);
});

const createStaffKeySchema = z.object({
    version: z.number().int().positive(),
    publicKey: z.string().min(1).max(20000),
    signature: z.string().min(1).max(SIGNATURE_B64_MAX),
    shares: z.array(z.object({
        userId: z.string().min(1).max(64),
        encryptedPrivateKey: z.string().min(1).max(16384),
    })).max(200),
}).strict();

router.post('/staff-key', async (req: Request, res: Response): Promise<void> => {
    try {
        const userId = req.user!.sub;
        if (userId !== SUPER_ADMIN_ID) {
            res.status(403).json({ error: 'Seul le super-admin peut créer une version de la clé d\'équipe.' });
            return;
        }
        const parsed = createStaffKeySchema.safeParse(req.body);
        if (!parsed.success) {
            res.status(400).json({ error: 'Payload invalide' });
            return;
        }
        const { version, publicKey, signature, shares } = parsed.data;

        // E2EE v5 : migration ouverte, plus de clé d'équipe RSA ; et son auteur doit pouvoir lire sa propre copie.
        if (migrationOpen() && (!isPqStaffKey(publicKey) || (await excludedFromNewKeys(prisma, [userId])).size > 0)) {
            res.status(409).json({ error: "La clé d'équipe doit être créée avec la nouvelle version du chiffrement.", reason: 'v5_required' });
            return;
        }

        const current = await prisma.supportStaffKey.findFirst({ orderBy: { version: 'desc' }, select: { version: true } });
        const expected = (current?.version ?? 0) + 1;
        if (version !== expected) {
            res.status(409).json({ error: `Version attendue : ${expected}` });
            return;
        }

        // shares doit couvrir chaque membre ayant une publicKey (§5).
        const staffIds = await getSupportStaffIds();
        const staffWithKey = await staffKeyRecipients(prisma, staffIds);
        const providedIds = new Set(shares.map((s) => s.userId));
        const missing = staffWithKey.filter((m) => !providedIds.has(m.id)).map((m) => m.id);
        if (missing.length > 0) {
            res.status(400).json({ error: 'Il manque des copies pour certains membres de l\'équipe.', missing });
            return;
        }
        // Un share ne peut être créé que pour un membre actuel de l'équipe.
        const staffSet = new Set(staffIds);
        if (shares.some((s) => !staffSet.has(s.userId))) {
            res.status(400).json({ error: 'Un destinataire de share n\'est pas membre de l\'équipe support.' });
            return;
        }

        const allowed = await allowedCopies(prisma, shares);
        await prisma.$transaction(async (tx) => {
            await tx.supportStaffKey.create({ data: { version, publicKey, signature, signerId: userId } });
            if (allowed.length > 0) {
                await tx.supportStaffKeyShare.createMany({
                    data: allowed.map((s) => ({ version, userId: s.userId, encryptedPrivateKey: s.encryptedPrivateKey, createdBy: userId })),
                    skipDuplicates: true,
                });
            }
        });

        res.status(201).json({ success: true, version });
    } catch (error) {
        console.error('[SUPPORT] Erreur création clé d\'équipe:', error);
        res.status(500).json({ error: 'Erreur interne' });
    }
});

router.get('/staff-key/missing-shares', async (req: Request, res: Response): Promise<void> => {
    if (!(await isSupportStaff(req.user!.sub))) {
        res.status(403).json({ error: "Accès refusé : réservé à l'équipe support." });
        return;
    }
    const current = await prisma.supportStaffKey.findFirst({ orderBy: { version: 'desc' }, select: { version: true } });
    if (!current) {
        res.json([]);
        return;
    }
    const staffIds = await getSupportStaffIds();
    const staffWithKey = await staffKeyRecipients(prisma, staffIds);
    const existing = await prisma.supportStaffKeyShare.findMany({
        where: { version: current.version, userId: { in: staffWithKey.map((m) => m.id) } },
        select: { userId: true },
    });
    const have = new Set(existing.map((e) => e.userId));
    const missing = staffWithKey
        .filter((m) => !have.has(m.id))
        .map((m) => ({ version: current.version, userId: m.id, publicKey: m.publicKey }));
    res.json(missing);
});

const createSharesSchema = z.object({
    shares: z.array(z.object({
        version: z.number().int().positive(),
        userId: z.string().min(1).max(64),
        encryptedPrivateKey: z.string().min(1).max(16384),
    })).min(1).max(200),
}).strict();

router.post('/staff-key/shares', async (req: Request, res: Response): Promise<void> => {
    try {
        const userId = req.user!.sub;
        if (!(await isSupportStaff(userId))) {
            res.status(403).json({ error: "Accès refusé : réservé à l'équipe support." });
            return;
        }
        const parsed = createSharesSchema.safeParse(req.body);
        if (!parsed.success) {
            res.status(400).json({ error: 'Payload invalide' });
            return;
        }

        // Le créateur doit lui-même détenir chaque version qu'il distribue
        // (preuve d'accès légitime, même raisonnement que distribute-thread-keys).
        const versions = [...new Set(parsed.data.shares.map((s) => s.version))];
        const held = await prisma.supportStaffKeyShare.findMany({
            where: { userId, version: { in: versions } },
            select: { version: true },
        });
        const heldVersions = new Set(held.map((h) => h.version));
        if (versions.some((v) => !heldVersions.has(v))) {
            res.status(403).json({ error: 'Vous ne détenez pas toutes les versions à distribuer.' });
            return;
        }

        // Cible = membre ACTUEL de l'équipe uniquement.
        const staffSet = new Set(await getSupportStaffIds());
        const targets = await allowedCopies(prisma, parsed.data.shares.filter((s) => staffSet.has(s.userId)));

        // Création seulement, jamais d'écrasement (même règle que
        // distribute-thread-keys) : createMany + skipDuplicates sur la
        // contrainte unique (version, userId).
        const result = targets.length > 0
            ? await prisma.supportStaffKeyShare.createMany({
                data: targets.map((s) => ({ version: s.version, userId: s.userId, encryptedPrivateKey: s.encryptedPrivateKey, createdBy: userId })),
                skipDuplicates: true,
            })
            : { count: 0 };

        res.json({ success: true, created: result.count });
    } catch (error) {
        console.error('[SUPPORT] Erreur distribution des shares:', error);
        res.status(500).json({ error: 'Erreur interne' });
    }
});

// ---------------------------------------------------------------------------
// Client
// ---------------------------------------------------------------------------

const MAX_OPEN_TICKETS_PER_USER = 10;
const MAX_TICKETS_PER_HOUR = 5;

router.post('/tickets', async (req: Request, res: Response): Promise<void> => {
    try {
        const userId = req.user!.sub;
        const parsed = createTicketSchema.safeParse(req.body);
        if (!parsed.success) {
            res.status(400).json({ error: 'Payload invalide' });
            return;
        }
        const { id, titleCipher, titleIv, organizationId, keys, firstMessage } = parsed.data;

        if (organizationId) {
            const member = await prisma.orgMember.findUnique({
                where: { organizationId_userId: { organizationId, userId } },
                select: { id: true },
            });
            if (!member) {
                res.status(403).json({ error: "Vous n'êtes pas membre de cette organisation." });
                return;
            }
        }

        const openCount = await prisma.supportTicket.count({
            where: { creatorId: userId, status: { notIn: ['RESOLVED', 'CLOSED'] } },
        });
        if (openCount >= MAX_OPEN_TICKETS_PER_USER) {
            res.status(429).json({ error: `Limite de ${MAX_OPEN_TICKETS_PER_USER} tickets ouverts atteinte.` });
            return;
        }
        const hourAgo = new Date(Date.now() - 60 * 60 * 1000);
        const recentCount = await prisma.supportTicket.count({
            where: { creatorId: userId, createdAt: { gte: hourAgo } },
        });
        if (recentCount >= MAX_TICKETS_PER_HOUR) {
            res.status(429).json({ error: 'Trop de tickets créés récemment, réessayez plus tard.' });
            return;
        }

        const currentStaffKey = await prisma.supportStaffKey.findFirst({ orderBy: { version: 'desc' }, select: { version: true } });
        if (!currentStaffKey || currentStaffKey.version !== keys.staff.staffKeyVersion) {
            res.status(409).json({ error: "La clé d'équipe fournie n'est pas la version courante." });
            return;
        }

        let ticket: TicketWithRelations;
        let firstMessageId = '';
        try {
            await prisma.$transaction(async (tx) => {
                await tx.supportTicket.create({
                    data: {
                        id,
                        creatorId: userId,
                        organizationId: organizationId ?? null,
                        titleCipher: titleCipher ?? null,
                        titleIv: titleIv ?? null,
                        status: 'PENDING',
                    },
                });
                await tx.supportTicketKey.create({
                    data: {
                        ticketId: id, kind: 'PUBLIC', userId,
                        encryptedKey: keys.creator.encryptedKey, creatorId: userId,
                        commitment: keys.creator.commitment ?? null, signature: keys.creator.signature ?? null,
                    },
                });
                await tx.supportTicketKey.create({
                    data: {
                        ticketId: id, kind: 'PUBLIC', staffKeyVersion: keys.staff.staffKeyVersion,
                        encryptedKey: keys.staff.encryptedKey, creatorId: userId,
                        commitment: keys.staff.commitment ?? null, signature: keys.staff.signature ?? null,
                    },
                });
                const message = await tx.supportMessage.create({
                    data: {
                        ticketId: id, channel: 'PUBLIC', senderId: userId,
                        content: firstMessage.content, nonce: firstMessage.nonce, iv: firstMessage.iv ?? null,
                    },
                });
                // Renvoyé au client (ci-dessous) : sans lui, attacher les
                // pièces jointes du premier message demandait un aller-retour
                // support:join + support:leave juste pour en retrouver l'id.
                firstMessageId = message.id;
                await tx.supportTicketEvent.create({ data: { ticketId: id, type: 'CREATED', actorId: userId } });
            });
        } catch (error) {
            // Collision d'id (UUID client déjà utilisé) : conflit explicite
            // plutôt qu'une 500 opaque — l'id est généré côté client (§2.2).
            res.status(409).json({ error: 'Identifiant de ticket déjà utilisé.' });
            return;
        }

        const loaded = await loadTicket(id);
        if (!loaded) {
            res.status(500).json({ error: 'Erreur interne' });
            return;
        }
        ticket = loaded;

        io.to('support-staff').emit('support:ticket-created', toStaffDTO(ticket));

        // Notification à toute l'équipe (§7) — jamais le contenu du message.
        const staffIds = await getSupportStaffIds();
        await Promise.all(staffIds.map((staffId) =>
            createAndSendNotification({
                userId: staffId,
                senderId: userId,
                type: 'SUPPORT_TICKET_NEW',
                title: 'Nouveau ticket de support',
                body: `Ticket #${ticket.number}`,
                data: { ticketId: id, number: ticket.number, route: `/support-panel/${id}` },
            }).catch((err) => console.error('[SUPPORT] Notification ticket créé:', err))
        ));

        // Plan d'action (12 §4.2, `support.create`) : en-tête facultatif, sans effet sur les droits ni sur la réponse.
        await recordSupportPlanOutput(userId, req.header('X-Synco-Plan'), { ticketId: id, id });

        res.status(201).json({ ...toClientDTO(ticket, userId), firstMessageId });
    } catch (error) {
        console.error('[SUPPORT] Erreur création ticket:', error);
        res.status(500).json({ error: 'Erreur interne' });
    }
});

router.get('/tickets', async (req: Request, res: Response): Promise<void> => {
    res.json(await listOwnTickets(req.user!.sub));
});

router.get('/tickets/:id', async (req: Request, res: Response): Promise<void> => {
    const userId = req.user!.sub;
    const ticket = await loadTicket(String(req.params.id));
    if (!ticket) {
        res.status(404).json({ error: 'Ticket introuvable' });
        return;
    }
    // L'équipe passe avant le créateur : un modérateur qui a ouvert son
    // propre ticket a aussi besoin de la vue équipe (tags, fil interne,
    // assignation) — sinon il ne verrait jamais ces tickets autrement qu'en
    // simple client, alors qu'il en fait partie de l'équipe destinataire.
    if (await isSupportStaff(userId)) {
        res.json(toStaffDTO(ticket));
        return;
    }
    if (ticket.creatorId === userId) {
        res.json(toClientDTO(ticket, userId));
        return;
    }
    // Ni créateur ni équipe : 404 plutôt que 403, pour ne pas confirmer
    // l'existence du ticket à un tiers (même convention que requireThreadAccess).
    res.status(404).json({ error: 'Ticket introuvable' });
});

router.get('/tickets/:id/events', async (req: Request, res: Response): Promise<void> => {
    const userId = req.user!.sub;
    const ticketId = String(req.params.id);
    const ticket = await prisma.supportTicket.findUnique({ where: { id: ticketId }, select: { creatorId: true } });
    if (!ticket) {
        res.status(404).json({ error: 'Ticket introuvable' });
        return;
    }
    if (ticket.creatorId !== userId && !(await isSupportStaff(userId))) {
        res.status(404).json({ error: 'Ticket introuvable' });
        return;
    }
    const events = await prisma.supportTicketEvent.findMany({
        where: { ticketId },
        orderBy: { createdAt: 'asc' },
    });
    res.json(await Promise.all(events.map(toEventDTO)));
});

// GET /api/support/tickets/:id/pinned-message — le résumé épinglé du fil
// interne (§8 "message épinglé") peut se trouver hors des pages d'historique
// déjà chargées par le client ; sans cette route, il restait invisible tant
// que son message n'avait pas été parcouru. Réservé à l'équipe : INTERNAL
// n'atteint jamais le client (§1 "Visibilité").
router.get('/tickets/:id/pinned-message', async (req: Request, res: Response): Promise<void> => {
    if (!(await requireStaff(req, res))) return;
    const ticketId = String(req.params.id);
    const message = await prisma.supportMessage.findFirst({
        where: { ticketId, channel: 'INTERNAL', pinned: true },
        include: supportMessageInclude,
    });
    res.json(message ? toSupportMessageDTO(message) : null);
});

router.post('/tickets/:id/close', async (req: Request, res: Response): Promise<void> => {
    const result = await closeOwnTicket(req.user!.sub, String(req.params.id));
    if (!result.ok) {
        res.status(result.status).json({ error: result.error });
        return;
    }
    res.json(result.data);
});

router.post('/tickets/:id/reopen', async (req: Request, res: Response): Promise<void> => {
    const result = await reopenOwnTicket(req.user!.sub, String(req.params.id));
    if (!result.ok) {
        res.status(result.status).json({ error: result.error });
        return;
    }
    res.json(result.data);
});

// ---------------------------------------------------------------------------
// Équipe — toutes ces routes exigent isSupportStaff (pas de supportMiddleware
// dédié ici : le fichier mélange client et équipe, chaque route vérifie
// explicitement — voir index.ts pour le montage).
// ---------------------------------------------------------------------------

async function requireStaff(req: Request, res: Response): Promise<boolean> {
    if (!(await isSupportStaff(req.user!.sub))) {
        res.status(403).json({ error: "Accès refusé : réservé à l'équipe support." });
        return false;
    }
    return true;
}

router.get('/staff/tickets', async (req: Request, res: Response): Promise<void> => {
    if (!(await requireStaff(req, res))) return;
    const userId = req.user!.sub;

    const where: Prisma.SupportTicketWhereInput = {};
    const status = req.query.status;
    if (typeof status === 'string') where.status = status as SupportTicketStatus;
    const priority = req.query.priority;
    if (typeof priority === 'string') where.priority = priority as SupportTicketPriority;
    const assignee = req.query.assignee;
    if (assignee === 'me') where.assigneeId = userId;
    else if (assignee === 'none') where.assigneeId = null;
    else if (typeof assignee === 'string') where.assigneeId = assignee;
    const orgId = req.query.orgId;
    if (typeof orgId === 'string') where.organizationId = orgId;
    const tag = req.query.tag;
    if (typeof tag === 'string') where.tags = { some: { tagId: tag } };
    const cursor = req.query.cursor;

    const tickets = await prisma.supportTicket.findMany({
        where,
        include: ticketWithRelationsInclude,
        orderBy: { lastMessageAt: 'desc' },
        take: 50,
        ...(typeof cursor === 'string' ? { skip: 1, cursor: { id: cursor } } : {}),
    });
    res.json(tickets.map(toStaffDTO));
});

router.post('/tickets/:id/claim', async (req: Request, res: Response): Promise<void> => {
    if (!(await requireStaff(req, res))) return;
    const userId = req.user!.sub;
    const ticketId = String(req.params.id);
    const parsed = claimSchema.safeParse(req.body);
    if (!parsed.success) {
        res.status(400).json({ error: 'Payload invalide' });
        return;
    }

    // Écriture conditionnelle : déjà pris (assigneeId non nul) ⇒ 0 ligne
    // touchée ⇒ 409 (SUPPORT_FEATURE.md §5, "claim").
    const { count } = await prisma.supportTicket.updateMany({
        where: { id: ticketId, assigneeId: null },
        data: { assigneeId: userId, status: 'IN_PROGRESS', priority: parsed.data.priority },
    });
    if (count === 0) {
        const exists = await prisma.supportTicket.findUnique({ where: { id: ticketId }, select: { id: true } });
        res.status(exists ? 409 : 404).json({ error: exists ? 'Ticket déjà pris en charge.' : 'Ticket introuvable' });
        return;
    }

    // L'internalKey n'est acceptée que si aucune clé INTERNAL n'existe
    // encore pour ce ticket (création seulement, §5 "claim").
    if (parsed.data.internalKey) {
        await prisma.supportTicketKey.createMany({
            data: [{
                ticketId, kind: 'INTERNAL', staffKeyVersion: parsed.data.internalKey.staffKeyVersion,
                encryptedKey: parsed.data.internalKey.encryptedKey, creatorId: userId,
                commitment: parsed.data.internalKey.commitment ?? null, signature: parsed.data.internalKey.signature ?? null,
            }],
            skipDuplicates: true,
        });
    }

    const event = await recordEvent(ticketId, 'CLAIMED', userId);
    const ticket = await loadTicket(ticketId);
    if (ticket) await broadcastTicketUpdated(ticket);
    void broadcastEvent(ticketId, event);
    res.json(ticket ? toStaffDTO(ticket) : { success: true });
});

router.post('/tickets/:id/internal-key', async (req: Request, res: Response): Promise<void> => {
    if (!(await requireStaff(req, res))) return;
    const userId = req.user!.sub;
    const ticketId = String(req.params.id);
    const parsed = staffKeyInSchema.safeParse(req.body);
    if (!parsed.success) {
        res.status(400).json({ error: 'Payload invalide' });
        return;
    }
    const created = await prisma.supportTicketKey.createMany({
        data: [{
            ticketId, kind: 'INTERNAL', staffKeyVersion: parsed.data.staffKeyVersion,
            encryptedKey: parsed.data.encryptedKey, creatorId: userId,
            commitment: parsed.data.commitment ?? null, signature: parsed.data.signature ?? null,
        }],
        skipDuplicates: true,
    });
    res.status(created.count > 0 ? 201 : 200).json({ success: true, created: created.count > 0 });
});

router.post('/tickets/:id/transfer', async (req: Request, res: Response): Promise<void> => {
    if (!(await requireStaff(req, res))) return;
    const userId = req.user!.sub;
    const role = await getSupportRole(userId);
    const ticketId = String(req.params.id);
    const parsed = transferSchema.safeParse(req.body);
    if (!parsed.success) {
        res.status(400).json({ error: 'Payload invalide' });
        return;
    }

    const ticket = await prisma.supportTicket.findUnique({ where: { id: ticketId }, select: { assigneeId: true } });
    if (!ticket) {
        res.status(404).json({ error: 'Ticket introuvable' });
        return;
    }
    const isPrivileged = role === 'superadmin' || role === 'admin';
    if (ticket.assigneeId !== userId && !isPrivileged) {
        res.status(403).json({ error: "Seul l'assigné (ou un admin) peut transférer ce ticket." });
        return;
    }
    if (!(await isSupportStaff(parsed.data.toUserId))) {
        res.status(400).json({ error: "La cible n'est pas membre de l'équipe support." });
        return;
    }

    await prisma.supportTicket.update({
        where: { id: ticketId },
        data: { assigneeId: parsed.data.toUserId, status: 'IN_PROGRESS' },
    });
    const event = await recordEvent(ticketId, 'TRANSFERRED', userId, { to: parsed.data.toUserId });
    const updated = await loadTicket(ticketId);
    if (updated) await broadcastTicketUpdated(updated);
    void broadcastEvent(ticketId, event);

    await createAndSendNotification({
        userId: parsed.data.toUserId,
        senderId: userId,
        type: 'SUPPORT_TICKET_ASSIGNED',
        title: 'Ticket de support transféré',
        body: updated ? `Ticket #${updated.number}` : 'Un ticket vous a été transféré',
        data: { ticketId, number: updated?.number, route: `/support-panel/${ticketId}` },
    }).catch((err) => console.error('[SUPPORT] Notification transfert:', err));

    res.json(updated ? toStaffDTO(updated) : { success: true });
});

router.post('/tickets/:id/release', async (req: Request, res: Response): Promise<void> => {
    if (!(await requireStaff(req, res))) return;
    const userId = req.user!.sub;
    const role = await getSupportRole(userId);
    const ticketId = String(req.params.id);

    const ticket = await prisma.supportTicket.findUnique({ where: { id: ticketId }, select: { assigneeId: true } });
    if (!ticket) {
        res.status(404).json({ error: 'Ticket introuvable' });
        return;
    }
    const isPrivileged = role === 'superadmin' || role === 'admin';
    if (ticket.assigneeId !== userId && !isPrivileged) {
        res.status(403).json({ error: "Seul l'assigné (ou un admin) peut libérer ce ticket." });
        return;
    }

    await prisma.supportTicket.update({ where: { id: ticketId }, data: { assigneeId: null, status: 'PENDING' } });
    const event = await recordEvent(ticketId, 'RELEASED', userId);
    const updated = await loadTicket(ticketId);
    if (updated) await broadcastTicketUpdated(updated);
    void broadcastEvent(ticketId, event);
    res.json(updated ? toStaffDTO(updated) : { success: true });
});

router.patch('/tickets/:id', async (req: Request, res: Response): Promise<void> => {
    if (!(await requireStaff(req, res))) return;
    const userId = req.user!.sub;
    const ticketId = String(req.params.id);
    const parsed = patchTicketSchema.safeParse(req.body);
    if (!parsed.success || (!parsed.data.priority && !parsed.data.status)) {
        res.status(400).json({ error: 'Payload invalide' });
        return;
    }

    const existing = await prisma.supportTicket.findUnique({ where: { id: ticketId }, select: { priority: true, status: true, creatorId: true } });
    if (!existing) {
        res.status(404).json({ error: 'Ticket introuvable' });
        return;
    }

    const data: Prisma.SupportTicketUpdateInput = {};
    if (parsed.data.priority) data.priority = parsed.data.priority;
    if (parsed.data.status) {
        data.status = parsed.data.status;
        data.closedAt = parsed.data.status === 'CLOSED' ? new Date() : null;
    }
    await prisma.supportTicket.update({ where: { id: ticketId }, data });

    const events: Awaited<ReturnType<typeof recordEvent>>[] = [];
    if (parsed.data.priority && parsed.data.priority !== existing.priority) {
        events.push(await recordEvent(ticketId, 'PRIORITY_CHANGED', userId, { from: existing.priority, to: parsed.data.priority }));
    }
    if (parsed.data.status && parsed.data.status !== existing.status) {
        events.push(await recordEvent(ticketId, 'STATUS_CHANGED', userId, { from: existing.status, to: parsed.data.status }));
    }

    const updated = await loadTicket(ticketId);
    if (updated) await broadcastTicketUpdated(updated);
    for (const event of events) void broadcastEvent(ticketId, event);

    // Notification au client (§7) : changement de statut/urgence.
    if (parsed.data.status && parsed.data.status !== existing.status) {
        await createAndSendNotification({
            userId: existing.creatorId, senderId: userId, type: 'SUPPORT_TICKET_STATUS',
            title: 'Statut de votre ticket mis à jour', body: updated ? `Ticket #${updated.number}` : 'Votre ticket a été mis à jour',
            data: { ticketId, number: updated?.number, route: `/support/${ticketId}` },
        }).catch((err) => console.error('[SUPPORT] Notification statut:', err));
    }
    if (parsed.data.priority && parsed.data.priority !== existing.priority) {
        await createAndSendNotification({
            userId: existing.creatorId, senderId: userId, type: 'SUPPORT_TICKET_PRIORITY',
            title: 'Urgence de votre ticket mise à jour', body: updated ? `Ticket #${updated.number}` : 'Votre ticket a été mis à jour',
            data: { ticketId, number: updated?.number, route: `/support/${ticketId}` },
        }).catch((err) => console.error('[SUPPORT] Notification urgence:', err));
    }

    res.json(updated ? toStaffDTO(updated) : { success: true });
});

/**
 * Suppression définitive d'un ticket — toute l'équipe support (modérateurs
 * compris). Clés, messages, événements et tags partent en cascade ; les
 * pièces jointes aussi (StoredFile.supportMessage onDelete: Cascade), leurs
 * blobs étant balayés par cdnMaintenance. Les notifications, elles, n'ont
 * pas de FK vers le ticket : on les retire explicitement, sinon elles
 * resteraient non lues pour toujours chez le client et l'équipe.
 */
router.delete('/tickets/:id', async (req: Request, res: Response): Promise<void> => {
    if (!(await requireStaff(req, res))) return;
    const ticketId = String(req.params.id);

    const ticket = await prisma.supportTicket.findUnique({ where: { id: ticketId }, select: { creatorId: true } });
    if (!ticket) {
        res.status(404).json({ error: 'Ticket introuvable' });
        return;
    }

    await deleteSupportTicketNotifications([ticketId]);
    await prisma.supportTicket.delete({ where: { id: ticketId } });

    // Un seul emit sur l'union des rooms (socket.io déduplique) : le client,
    // chaque membre de l'équipe même hors du panel (pour retirer ses
    // notifications en mémoire), et quiconque a le ticket ouvert.
    const staffIds = await getSupportStaffIds();
    io.to([
        `user:${ticket.creatorId}`,
        ...staffIds.map((id) => `user:${id}`),
        'support-staff',
        `support:${ticketId}`,
        `support:${ticketId}:internal`,
    ]).emit('support:ticket-deleted', { ticketId });

    res.json({ success: true });
});

router.put('/tickets/:id/tags', async (req: Request, res: Response): Promise<void> => {
    if (!(await requireStaff(req, res))) return;
    const ticketId = String(req.params.id);
    const parsed = tagsSchema.safeParse(req.body);
    if (!parsed.success) {
        res.status(400).json({ error: 'Payload invalide' });
        return;
    }
    const ticket = await prisma.supportTicket.findUnique({ where: { id: ticketId }, select: { id: true } });
    if (!ticket) {
        res.status(404).json({ error: 'Ticket introuvable' });
        return;
    }
    const validTags = await prisma.supportTag.findMany({ where: { id: { in: parsed.data.tagIds } }, select: { id: true } });
    await prisma.$transaction([
        prisma.supportTicketTag.deleteMany({ where: { ticketId } }),
        prisma.supportTicketTag.createMany({ data: validTags.map((t) => ({ ticketId, tagId: t.id })) }),
    ]);
    const updated = await loadTicket(ticketId);
    if (updated) await broadcastTicketUpdated(updated);
    res.json(updated ? toStaffDTO(updated) : { success: true });
});

router.get('/tags', async (req: Request, res: Response): Promise<void> => {
    if (!(await requireStaff(req, res))) return;
    res.json(await prisma.supportTag.findMany({ orderBy: { name: 'asc' } }));
});

router.post('/tags', async (req: Request, res: Response): Promise<void> => {
    if (!(await requireStaff(req, res))) return;
    const userId = req.user!.sub;
    const parsed = createTagSchema.safeParse(req.body);
    if (!parsed.success) {
        res.status(400).json({ error: 'Payload invalide' });
        return;
    }
    try {
        const tag = await prisma.supportTag.create({ data: { ...parsed.data, createdBy: userId } });
        res.status(201).json(tag);
    } catch {
        res.status(409).json({ error: 'Un tag porte déjà ce nom.' });
    }
});

router.patch('/tags/:id', async (req: Request, res: Response): Promise<void> => {
    if (!(await requireStaff(req, res))) return;
    const parsed = updateTagSchema.safeParse(req.body);
    if (!parsed.success || Object.keys(parsed.data).length === 0) {
        res.status(400).json({ error: 'Payload invalide' });
        return;
    }
    try {
        const tag = await prisma.supportTag.update({ where: { id: String(req.params.id) }, data: parsed.data });
        res.json(tag);
    } catch {
        res.status(404).json({ error: 'Tag introuvable' });
    }
});

router.delete('/tags/:id', async (req: Request, res: Response): Promise<void> => {
    if (!(await requireStaff(req, res))) return;
    await prisma.supportTag.deleteMany({ where: { id: String(req.params.id) } });
    res.json({ success: true });
});

router.get('/tickets/:id/requester', async (req: Request, res: Response): Promise<void> => {
    if (!(await requireStaff(req, res))) return;
    const ticketId = String(req.params.id);
    const ticket = await prisma.supportTicket.findUnique({ where: { id: ticketId }, select: { creatorId: true } });
    if (!ticket) {
        res.status(404).json({ error: 'Ticket introuvable' });
        return;
    }
    const user = await prisma.user.findUnique({
        where: { id: ticket.creatorId },
        select: {
            id: true, name: true, email: true, pseudo: true, avatarUrl: true, job: true, description: true,
            createdAt: true, publicSignKey: true,
        },
    });
    if (!user) {
        res.status(404).json({ error: 'Demandeur introuvable' });
        return;
    }
    const memberships = await prisma.orgMember.findMany({
        where: { userId: user.id },
        include: {
            organization: { select: { id: true, name: true } },
            memberRoles: { include: { role: { select: { id: true, name: true, color: true, icon: true, position: true } } } },
        },
    });
    res.json({
        id: user.id, name: user.name, email: user.email, pseudo: user.pseudo,
        avatarUrl: user.avatarUrl, job: user.job, description: user.description,
        createdAt: user.createdAt.toISOString(), publicSignKey: user.publicSignKey,
        organizations: memberships.map((m) => ({
            id: m.organization.id, name: m.organization.name, role: m.role,
            roles: m.memberRoles.map((mr) => mr.role).sort((a, b) => b.position - a.position),
            joinedAt: m.createdAt.toISOString(),
        })),
    });
});

const staffDirectorySelect = { ...userLiteSelect, publicKey: true, publicSignKey: true } as const;

router.get('/staff/members', async (req: Request, res: Response): Promise<void> => {
    if (!(await requireStaff(req, res))) return;
    const staffIds = await getSupportStaffIds();
    // publicKey/publicSignKey : la mise en place et la rotation de la clé
    // d'équipe (§2.1) en ont besoin pour chaque membre, et l'équipe pour
    // vérifier les enveloppes FC4 d'un collègue (créateur de la clé
    // INTERNAL) — ni l'un ni l'autre n'est secret (déjà public par essence).
    const users = await prisma.user.findMany({ where: { id: { in: staffIds } }, select: staffDirectorySelect });
    const roles = await Promise.all(users.map((u) => getSupportRole(u.id)));
    res.json(users.map((u, i) => ({ ...u, role: roles[i] })));
});

// GET /api/support/staff/public-keys — mise en place et rotation de la clé
// d'équipe (§2.1) : il faut la clé publique de chaque membre pour lui
// sceller une copie. Route dédiée plutôt que de réutiliser /users/:id,
// bornée à l'organisation partagée (le super-admin n'est pas forcément dans
// la même organisation que tous les modérateurs).
router.get('/staff/public-keys', async (req: Request, res: Response): Promise<void> => {
    if (!(await requireStaff(req, res))) return;
    const staffIds = await getSupportStaffIds();
    const users = await prisma.user.findMany({ where: { id: { in: staffIds } }, select: staffDirectorySelect });
    res.json(users.map((u) => ({ userId: u.id, publicKey: u.publicKey, publicSignKey: u.publicSignKey })));
});

export default router;
