import type { ServiceCtx } from './conversationResult.js';

/**
 * Annuaire minimal servi au runtime (L03d) : autorisations actives (00 §6 Q18, PC18) et noms
 * d'affichage des délégants pour le dashboard du runtime (PC17).
 *
 * Périmètre : uniquement l'org et le runtime APPELANTS (contexte signé), et uniquement des
 * utilisateurs qui ont une délégation vers ce runtime. Jamais d'e-mail : le nom d'affichage est
 * `User.name` puis `User.pseudo`, à condition qu'il ne soit pas une adresse e-mail (le realm Keycloak a
 * `username == email` et `User.name` retombe sur l'e-mail quand prénom et nom sont vides,
 * `getUserProfile.ts`). Sinon `null` : le dashboard affiche alors l'identifiant.
 */

export const DISPLAY_NAME_MAX = 128;

// Caractères de contrôle (C0, DEL, C1) et séparateurs de ligne/paragraphe : jamais dans un nom affiché.
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;

export interface DisplayNameSource {
    name?: string | null;
    pseudo?: string | null;
    email?: string | null;
}

/** Nom d'affichage sûr (jamais l'e-mail), ou `null`. */
export function safeDisplayName(u: DisplayNameSource): string | null {
    const email = (u.email ?? '').trim().toLowerCase();
    for (const raw of [u.name, u.pseudo]) {
        if (typeof raw !== 'string') continue;
        const v = raw.replace(CONTROL, ' ').trim();
        if (!v || v.includes('@') || (email && v.toLowerCase() === email)) continue;
        return Array.from(v).slice(0, DISPLAY_NAME_MAX).join('');
    }
    return null;
}

/** Noms d'affichage des utilisateurs donnés (l'appelant a déjà restreint la liste aux délégants). */
export async function displayNamesFor(ctx: ServiceCtx, userIds: string[]): Promise<Map<string, string | null>> {
    const ids = [...new Set(userIds)];
    const out = new Map<string, string | null>();
    if (!ids.length) return out;
    const users = await ctx.db.user.findMany({ where: { id: { in: ids } }, select: { id: true, name: true, pseudo: true, email: true } });
    for (const u of users) out.set(u.id, safeDisplayName(u));
    return out;
}

export interface ActiveAuthorizationView {
    authId: string;
    sessionId: string;
    userId: string;
    delegationId: string;
    /** Expiration de l'autorisation, secondes Unix (= `exp` de la délégation au renouvellement). */
    exp: number;
    displayName: string | null;
}

export interface ActiveAuthorizationsPage {
    authorizations: ActiveAuthorizationView[];
    /** Curseur de la page suivante (`authId`), ou `null`. */
    next: string | null;
}

export const AUTHORIZATIONS_PAGE_MAX = 500;

/**
 * Autorisations de session ACTIVES de l'org pour ce runtime (Q18) : non révoquées, non expirées,
 * toujours l'autorisation active de leur conversation, dont la délégation est active et non expirée
 * (même runtime, même org) et dont l'utilisateur est encore membre de l'org et non banni. Mêmes
 * conditions que le second verrou : une autorisation listée ici est utilisable.
 *
 * Pagination par `authId` (ordre de création) : la page est lue PUIS filtrée, elle peut donc compter
 * moins de `limit` éléments sans être la dernière ; seul `next = null` marque la fin.
 */
export async function listActiveAuthorizations(
    ctx: ServiceCtx,
    rt: { runtimeId: string; orgId: string },
    after: string | undefined,
    limit: number,
): Promise<ActiveAuthorizationsPage | null> {
    const base = { runtimeId: rt.runtimeId, orgId: rt.orgId, activeSessionId: { not: null }, revokedAt: null, expiresAt: { gt: ctx.now } };
    let cursor = {};
    if (after) {
        // Relecture M1 : curseur lu sans filtre d'activité (une autorisation révoquée entre deux pages reste
        // un curseur valide), mais limité au runtime et à l'org appelants.
        const c = await ctx.db.aiSessionAuthorization.findFirst({ where: { runtimeId: rt.runtimeId, orgId: rt.orgId, id: after }, select: { createdAt: true } });
        if (!c) return null;
        cursor = { OR: [{ createdAt: { gt: c.createdAt } }, { createdAt: c.createdAt, id: { gt: after } }] };
    }
    const rows = await ctx.db.aiSessionAuthorization.findMany({
        where: { ...base, ...cursor },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        take: limit,
        select: { id: true, sessionId: true, activeSessionId: true, userId: true, delegationId: true, expiresAt: true },
    });
    const next = rows.length === limit ? rows[rows.length - 1].id : null;
    if (!rows.length) return { authorizations: [], next };

    const delegationIds = [...new Set(rows.map((r) => r.delegationId))];
    const userIds = [...new Set(rows.map((r) => r.userId))];
    const [delegations, members, users] = await Promise.all([
        ctx.db.aiRuntimeDelegation.findMany({
            where: { id: { in: delegationIds }, runtimeId: rt.runtimeId, orgId: rt.orgId, status: 'active', expiresAt: { gt: ctx.now } },
            select: { id: true, userId: true },
        }),
        ctx.db.orgMember.findMany({ where: { organizationId: rt.orgId, userId: { in: userIds } }, select: { userId: true } }),
        ctx.db.user.findMany({ where: { id: { in: userIds } }, select: { id: true, name: true, pseudo: true, email: true, bannedAt: true } }),
    ]);
    const activeDelegation = new Map(delegations.map((d) => [d.id, d.userId]));
    const member = new Set(members.map((m) => m.userId));
    const userById = new Map(users.map((u) => [u.id, u]));

    const authorizations: ActiveAuthorizationView[] = [];
    for (const r of rows) {
        const u = userById.get(r.userId);
        if (r.activeSessionId !== r.sessionId) continue;
        if (activeDelegation.get(r.delegationId) !== r.userId) continue;
        if (!member.has(r.userId) || !u || u.bannedAt) continue;
        authorizations.push({
            authId: r.id,
            sessionId: r.sessionId,
            userId: r.userId,
            delegationId: r.delegationId,
            exp: Math.floor(r.expiresAt.getTime() / 1000),
            displayName: safeDisplayName(u),
        });
    }
    return { authorizations, next };
}
