import { Router, type Request, type Response } from 'express';
import { prisma } from '@/lib/prisma.js';
import { memberSearchLimiter, searchOrgMembers, type MemberSearchPort } from '@/services/orgMemberSearch.js';

/** Accès Prisma : membres triés par id, nom/e-mail/pseudo déchiffrés par la couche Prisma (jamais filtrés en base). */
export const prismaMemberSearchPort: MemberSearchPort = {
    async isMember(orgId, userId) {
        const m = await prisma.orgMember.findUnique({ where: { organizationId_userId: { organizationId: orgId, userId } }, select: { id: true } });
        return m !== null;
    },
    async page(orgId, afterId, take) {
        const rows = await prisma.orgMember.findMany({
            where: { organizationId: orgId, ...(afterId ? { id: { gt: afterId } } : {}) },
            orderBy: { id: 'asc' },
            take,
            select: { id: true, userId: true, role: true, user: { select: { name: true, email: true, pseudo: true, avatarUrl: true } } },
        });
        return rows.map((r) => ({ id: r.id, userId: r.userId, role: r.role, name: r.user.name, email: r.user.email, pseudo: r.user.pseudo, avatarUrl: r.user.avatarUrl }));
    },
};

/** `GET /api/orgs/:orgId/members/search?q=` (monté avant `orgsRouter`). */
export function createOrgMemberSearchRouter(port: MemberSearchPort = prismaMemberSearchPort): Router {
    const router = Router({ mergeParams: true });
    router.get('/', async (req: Request, res: Response): Promise<void> => {
        try {
            const userId = req.user!.sub;
            if (!memberSearchLimiter.take(userId)) { res.status(429).json({ error: 'rate_limited' }); return; }
            const q = typeof req.query.q === 'string' ? req.query.q : '';
            const r = await searchOrgMembers(port, userId, String(req.params.orgId), q);
            if (!r.ok) { res.status(r.status).json({ error: r.error }); return; }
            res.json({ people: r.people, truncated: r.truncated });
        } catch (error) {
            console.error('[orgs/members/search]', error instanceof Error ? error.name : 'error');
            res.status(500).json({ error: 'Internal Server Error' });
        }
    });
    return router;
}
