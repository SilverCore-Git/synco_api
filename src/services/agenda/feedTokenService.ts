import crypto from 'node:crypto';
import { prisma } from '@/lib/prisma.js';
import getPermission from '@/utils/getPermission.js';
import { ok, fail, type ServiceResult } from '@/services/ai/serviceResult.js';

function generateToken(): string {
    return crypto.randomBytes(24).toString('base64url');
}

function feedUrl(token: string): string {
    const base = process.env.API_PUBLIC_URL || '';
    return `${base}/api/integrations/agenda-feed/${token}.ics`;
}

export interface FeedTokenSummary {
    active: boolean;
    url: string | null;
    lastAccessedAt: Date | null;
}

export async function getFeedTokenStatus(userId: string, orgId: string): Promise<ServiceResult<FeedTokenSummary>> {
    const membership = await getPermission(userId, { orgId });
    if (!membership) return fail(403, "Vous n'êtes pas membre de cette organisation.");

    const existing = await prisma.agendaFeedToken.findUnique({
        where: { userId_organizationId: { userId, organizationId: orgId } }
    });

    return ok({
        active: !!existing,
        url: existing ? feedUrl(existing.token) : null,
        lastAccessedAt: existing?.lastAccessedAt ?? null
    });
}

// Remplace le token existant plutôt que d'en empiler un autre — un seul lien
// actif à la fois, régénérer invalide immédiatement l'ancien.
export async function regenerateFeedToken(userId: string, orgId: string): Promise<ServiceResult<FeedTokenSummary>> {
    const membership = await getPermission(userId, { orgId });
    if (!membership) return fail(403, "Vous n'êtes pas membre de cette organisation.");

    const token = generateToken();
    await prisma.agendaFeedToken.upsert({
        where: { userId_organizationId: { userId, organizationId: orgId } },
        create: { userId, organizationId: orgId, token },
        update: { token, lastAccessedAt: null }
    });

    return ok({ active: true, url: feedUrl(token), lastAccessedAt: null });
}

export async function disableFeedToken(userId: string, orgId: string): Promise<ServiceResult<{ disabled: true }>> {
    const membership = await getPermission(userId, { orgId });
    if (!membership) return fail(403, "Vous n'êtes pas membre de cette organisation.");

    await prisma.agendaFeedToken.deleteMany({ where: { userId, organizationId: orgId } });
    return ok({ disabled: true });
}

// Utilisé uniquement par la route publique de service du flux — jamais par
// une route authentifiée (voir routes/agendaFeed.ts).
export async function resolveAndTouchFeedToken(token: string): Promise<{ userId: string; organizationId: string } | null> {
    const row = await prisma.agendaFeedToken.findUnique({ where: { token } });
    if (!row) return null;

    // Le flux d'un ex-membre ne doit plus être servi, même si sa ligne a
    // survécu à l'expulsion (audit QA2).
    const membership = await prisma.orgMember.findUnique({
        where: { organizationId_userId: { organizationId: row.organizationId, userId: row.userId } },
        select: { id: true },
    });
    if (!membership) return null;

    prisma.agendaFeedToken.update({ where: { id: row.id }, data: { lastAccessedAt: new Date() } }).catch(() => {});

    return { userId: row.userId, organizationId: row.organizationId };
}
