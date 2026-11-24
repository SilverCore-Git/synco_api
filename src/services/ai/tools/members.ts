import { z } from 'zod';
import { permissionSchema, permissionValueSchema } from '@/config/permissions.config.js';
import { ok, fail, type ServiceResult } from '../serviceResult.js';
import type { ToolSpec } from '../toolSpec.js';
import {
    type SvcOutcome, type SvcOptions,
    listRoles, createRole, updateRole, reorderRoles, deleteRole, listRoleMembers, assignRoleMember, removeRoleMember,
    setMemberRoles, orgMemberIdsOf, myPermissions,
    getSpaceOverrides, setSpaceOverrides, getFolderOverrides, setFolderOverrides, getFileOverrides, setFileOverrides,
    TOOL_FORBIDDEN_GRANT,
} from '../../roleService.js';
import { updateOrganization, listMyOrganizations, getOrgSummary, listMembersPage, getMemberProfile } from '../../orgService.js';
import { kickMember } from '../../membershipRevocation.js';
import { createOrgInviteLink, sendOrgInviteEmail, listOrgInvites, revokeOrgInvite } from '../../orgInvites.js';

/**
 * Domaine `members` (catalogue L14 §3.9) : membres, rôles, permissions, organisation, invitations.
 *
 * Chaque outil appelle le service que la route HTTP appelle aussi : mêmes contrôles de permission, de
 * hiérarchie (`canActOnMember`, `canActOnRole`) et d'anti-escalade. Les outils qui accordent des droits
 * passent `{ agent: true }` : le service refuse alors d'accorder `ORG_AI` ou `ORG_ROLES`
 * (`tool_forbidden_grant`), quel que soit le délégant.
 *
 * Exclus, sans outil (PC87) : configuration de l'org (EX-5), création et suppression d'org (EX-6), compte
 * (EX-2), rôles de plateforme (EX-7), acceptation d'invitation (EX-12).
 */

const id = z.string().min(1).max(200);
const AGENT: SvcOptions = { agent: true };
const PAGE_LIMIT = z.number().int().min(1).max(100).optional();
const PERMISSIONS_LIST_MAX = 500;

/** Échec d'un service : même statut et même message que la route ; les détails utiles à l'agent sont ajoutés au texte. */
export function toToolResult<T, R = T>(outcome: SvcOutcome<T>, map?: (data: T) => R): ServiceResult<R> {
    if (outcome.ok) return ok(map ? map(outcome.data) : (outcome.data as unknown as R));
    const { error, permissions, detail } = outcome.body as { error?: unknown; permissions?: unknown; detail?: unknown };
    let message = typeof error === 'string' ? error : `Erreur ${outcome.status}`;
    if (Array.isArray(permissions) && permissions.length > 0) message += ` (${permissions.map(String).join(', ')})`;
    if (error === TOOL_FORBIDDEN_GRANT && typeof detail === 'string') message += ` : ${detail}`;
    return fail(outcome.status, message);
}

/** Échec en cours de lot : même message que la route, plus ce qui a déjà été fait. */
function partialFailure(outcome: Extract<SvcOutcome<unknown>, { ok: false }>, done: string[]): ServiceResult<never> {
    const r = toToolResult(outcome);
    const message = r.ok ? `Erreur ${outcome.status}` : r.error;
    return fail(outcome.status, done.length ? `${message} (déjà fait pour : ${done.join(', ')})` : message);
}

/** userIds → OrgMember.id (les routes de rôles désignent l'appartenance) ; tout identifiant inconnu de l'org fait échouer l'appel avant tout effet. */
async function resolveMembers(orgId: string, userIds: string[]): Promise<SvcOutcome<Array<{ userId: string; memberId: string }>>> {
    const unique = [...new Set(userIds)];
    const ids = await orgMemberIdsOf(orgId, unique);
    const missing = unique.filter(u => !ids.has(u));
    if (missing.length > 0) return { ok: false, status: 404, body: { error: 'Membre introuvable dans cette organisation', permissions: missing } };
    return { ok: true, data: unique.map(userId => ({ userId, memberId: ids.get(userId)! })) };
}

const overrideSchema = z.object({
    roleId: id.optional(),
    userId: id.optional(),
    permission: permissionSchema,
    value: permissionValueSchema,
});

/** Invitation sans son code (le code est le secret du lien) : l'agent désigne une invitation par `inviteId`. */
/** a***@domaine : l'adresse d'un invité ne va pas au modèle en clair. */
const maskEmail = (email: string | null): string | null => {
    if (!email) return null;
    const at = email.lastIndexOf('@');
    return at < 1 ? '***' : `${email[0]}***${email.slice(at)}`;
};

const inviteView = (i: { id: string; email: string | null; maxUses: number | null; uses: number; expiresAt: Date | null; createdAt: Date; creatorId: string }) => ({
    id: i.id,
    kind: i.email ? 'email' : 'link',
    email: maskEmail(i.email),
    maxUses: i.maxUses,
    uses: i.uses,
    expiresAt: i.expiresAt,
    createdAt: i.createdAt,
    creatorId: i.creatorId,
});

const base = { domain: 'members' as const, category: 'server' as const, runtime: 'yes' as const, core: false };

export const membersTools: ToolSpec[] = [
    // ── Lectures ─────────────────────────────────────────────────────────────
    {
        ...base,
        name: 'list_members',
        thirdPartyText: true,
        untrusted: 'member',
        risk: 'R0',
        defaultPolicy: 'auto',
        keywords: ['membres', 'lister', 'personnes', 'équipe', 'members', 'people', 'search member'],
        core: true,
        description: "Chercher des membres de l'organisation, par pages (100 au plus) : `query` filtre sur le nom ou le pseudo, `roleId` sur un rôle. Chaque membre porte un `cursor` ; si la page est pleine, `after` = cursor du dernier membre donne la suite.",
        parameters: z.object({ query: z.string().max(100).optional(), roleId: id.optional(), after: id.optional(), limit: PAGE_LIMIT }),
        mutating: false,
        // Tableau de membres (format historique de `list_members`, lu par l'app) : la suite se demande avec `after`.
        execute: async ({ orgId, userId, args }) => toToolResult(await listMembersPage(userId, orgId, args), (page) => page.members),
    },
    {
        ...base,
        name: 'get_member',
        thirdPartyText: true,
        untrusted: 'member',
        risk: 'R0',
        defaultPolicy: 'auto',
        keywords: ['membre', 'profil', 'member', 'profile', 'poste', 'rôles'],
        description: "Profil d'un membre de l'organisation (nom, poste, description, rôles). Jamais son e-mail.",
        parameters: z.object({ userId: id }),
        mutating: false,
        execute: async ({ orgId, userId, args }) => toToolResult(await getMemberProfile(userId, orgId, args.userId)),
    },
    {
        ...base,
        name: 'get_org',
        thirdPartyText: true,
        untrusted: 'org',
        risk: 'R0',
        defaultPolicy: 'auto',
        keywords: ['organisation', 'org', 'entreprise', 'informations', 'organization'],
        description: "Informations de l'organisation courante (nom, nombre de membres, modules actifs).",
        parameters: z.object({}),
        mutating: false,
        execute: async ({ orgId, userId }) => toToolResult(await getOrgSummary(userId, orgId)),
    },
    {
        ...base,
        name: 'list_my_orgs',
        thirdPartyText: true,
        untrusted: 'org',
        risk: 'R0',
        defaultPolicy: 'auto',
        keywords: ['mes organisations', 'orgs', 'my organizations'],
        description: "Mes organisations (noms seulement) ; l'agent reste dans l'organisation courante.",
        parameters: z.object({}),
        mutating: false,
        execute: async ({ userId }) => toToolResult(await listMyOrganizations(userId), (orgs) => orgs.slice(0, 100).map(o => ({ id: o.id, name: o.name }))),
    },
    {
        ...base,
        name: 'list_org_invites',
        thirdPartyText: true,
        untrusted: 'invite',
        risk: 'R0',
        defaultPolicy: 'auto',
        keywords: ['invitations', 'invitation', 'liens', 'invites', 'pending'],
        description: "Lister les invitations en cours de l'organisation (liens et e-mails), sans leur code, par pages.",
        parameters: z.object({ after: id.optional(), limit: PAGE_LIMIT }),
        mutating: false,
        execute: async ({ orgId, userId, args }) =>
            toToolResult(await listOrgInvites(userId, orgId, { limit: args.limit ?? 50, after: args.after }), (page) => ({ invites: page.items.map(inviteView), next: page.next })),
    },
    {
        ...base,
        name: 'list_roles',
        thirdPartyText: true,
        untrusted: 'role',
        risk: 'R0',
        defaultPolicy: 'auto',
        keywords: ['rôles', 'rôle', 'permissions', 'roles', 'hiérarchie'],
        description: "Lister les rôles de l'organisation, leur position, leurs permissions et leur nombre de membres.",
        parameters: z.object({}),
        mutating: false,
        execute: async ({ orgId, userId }) => toToolResult(await listRoles(userId, orgId, 200)),
    },
    {
        ...base,
        name: 'list_role_members',
        thirdPartyText: true,
        untrusted: 'member',
        risk: 'R0',
        defaultPolicy: 'auto',
        keywords: ['rôle', 'membres du rôle', 'role members', 'qui a le rôle'],
        description: "Lister les membres d'un rôle, par pages.",
        parameters: z.object({ roleId: id, after: id.optional(), limit: PAGE_LIMIT }),
        mutating: false,
        execute: async ({ orgId, userId, args }) =>
            toToolResult(await listRoleMembers(userId, orgId, args.roleId, { limit: args.limit ?? 50, after: args.after }), (page) => ({
                members: page.items.map(i => ({ userId: i.user.id, name: i.user.name, pseudo: i.user.pseudo, assignedAt: i.assignedAt })),
                next: page.next,
            })),
    },
    {
        ...base,
        name: 'get_my_permissions',
        thirdPartyText: false,
        risk: 'R0',
        defaultPolicy: 'auto',
        keywords: ['mes permissions', 'droits', 'puis-je', 'my permissions', 'can I'],
        description: "Mes permissions effectives dans l'organisation (ou dans un espace) : sert à ne proposer que ce qui est possible.",
        parameters: z.object({ spaceId: id.optional() }),
        mutating: false,
        execute: async ({ orgId, userId, args }) => {
            const resolved = await myPermissions(userId, orgId, { spaceId: args.spaceId });
            return resolved ? ok({ permissions: resolved }) : fail(403, "Vous n'êtes pas membre de cette organisation");
        },
    },
    {
        ...base,
        name: 'get_permissions',
        thirdPartyText: true,
        untrusted: 'role',
        risk: 'R0',
        defaultPolicy: 'auto',
        keywords: ['permissions', 'droits', 'surcharges', 'espace', 'dossier', 'fichier', 'overrides'],
        description: "Lire les surcharges de permissions d'un espace, d'un dossier (`folderId`, avec son espace) ou d'un fichier (`fileId`).",
        parameters: z.object({ spaceId: id, folderId: id.optional(), fileId: id.optional() }),
        mutating: false,
        execute: async ({ orgId, userId, args }) => {
            const outcome = args.fileId
                ? await getFileOverrides(userId, orgId, args.fileId, { strict: true })
                : args.folderId
                    ? await getFolderOverrides(userId, orgId, args.spaceId, args.folderId)
                    : await getSpaceOverrides(userId, orgId, args.spaceId);
            return toToolResult(outcome, (rows) => ({ overrides: rows.slice(0, PERMISSIONS_LIST_MAX), truncated: rows.length > PERMISSIONS_LIST_MAX }));
        },
    },

    // ── Organisation ─────────────────────────────────────────────────────────
    {
        ...base,
        name: 'update_org',
        thirdPartyText: false,
        risk: 'R2',
        defaultPolicy: 'ask',
        keywords: ['organisation', 'renommer', 'logo', 'nom', 'rename organization'],
        description: "Modifier le nom ou le logo (URL https) de l'organisation. Ne touche ni aux modules ni à la configuration IA.",
        parameters: z.object({ name: z.string().min(1).max(255).optional(), logo: z.url({ protocol: /^https$/ }).max(2000).optional() }).refine(a => a.name !== undefined || a.logo !== undefined, { message: 'name ou logo requis' }),
        mutating: true,
        // `activeModules` n'est jamais transmis : la configuration de l'org est hors des outils (EX-5).
        execute: async ({ orgId, userId, args }) =>
            toToolResult(await updateOrganization(userId, orgId, { name: args.name, logo: args.logo })),
    },

    // ── Membres et invitations ───────────────────────────────────────────────
    {
        ...base,
        name: 'remove_member',
        thirdPartyText: false,
        risk: 'R3',
        defaultPolicy: 'ask',
        keywords: ['exclure', 'expulser', 'retirer', 'membre', 'kick', 'remove member'],
        description: "Exclure un membre de l'organisation (révocation complète de ses accès). Jamais soi-même, le propriétaire ni un membre de rang égal ou supérieur.",
        parameters: z.object({ userId: id }),
        mutating: true,
        execute: async ({ orgId, userId, args }) => {
            const ids = await orgMemberIdsOf(orgId, [args.userId]);
            const memberId = ids.get(args.userId);
            if (!memberId) return fail(404, "L'utilisateur ciblé n'est pas ou plus membre de cette organisation.");
            return toToolResult(await kickMember(userId, orgId, memberId), () => ({ removedUserId: args.userId }));
        },
    },
    {
        ...base,
        name: 'create_org_invite_link',
        thirdPartyText: false,
        risk: 'R4',
        defaultPolicy: 'ask',
        keywords: ['inviter', 'invitation', 'lien', 'rejoindre', 'invite link'],
        description: "Créer un lien d'invitation à l'organisation (30 jours au plus, 10 usages par défaut, 1000 au plus). Le lien n'est jamais montré à l'agent : l'utilisateur le copie dans Paramètres > Invitations.",
        parameters: z.object({ expiresInHours: z.number().positive().max(720).optional(), maxUses: z.number().int().positive().max(1000).optional() }),
        mutating: true,
        execute: async ({ orgId, userId, args }) =>
            toToolResult(await createOrgInviteLink(userId, orgId, { maxUses: args.maxUses ?? 10, expiresInHours: args.expiresInHours ?? 24 * 7 }), (i) => ({
                // Le code est le secret du lien : jamais dans le résultat donné au modèle (PC103).
                inviteId: i.id, expiresAt: i.expiresAt, maxUses: i.maxUses,
            })),
    },
    {
        ...base,
        name: 'send_org_invite_email',
        thirdPartyText: false,
        risk: 'R4',
        defaultPolicy: 'ask',
        keywords: ['inviter', 'e-mail', 'email', 'invitation', 'envoyer', 'send invite'],
        description: "Inviter des personnes par e-mail (20 adresses au plus) : chacune reçoit une invitation nominative valable 7 jours.",
        parameters: z.object({ emails: z.array(z.email().max(255)).min(1).max(20) }),
        mutating: true,
        execute: async ({ orgId, userId, args }) => {
            const results: Array<{ email: string; status: 'sent' | 'failed'; reason?: string }> = [];
            for (const email of [...new Set(args.emails.map((e: string) => e.trim().toLowerCase()))] as string[]) {
                const outcome = await sendOrgInviteEmail(userId, orgId, email);
                if (outcome.ok) { results.push({ email, status: 'sent' }); continue; }
                // Droit manquant ou org pleine : même échec que la route, pour tout le lot.
                if (results.length === 0 && (outcome.status === 403 || outcome.body.error === 'org_member_limit')) return toToolResult(outcome);
                // Motif générique : ne dit pas si l'adresse appartient déjà à un membre.
                results.push({ email, status: 'failed', reason: outcome.body.error === 'org_member_limit' ? 'org_member_limit' : 'not_invited' });
            }
            return ok({ results });
        },
    },
    {
        ...base,
        name: 'revoke_org_invite',
        thirdPartyText: false,
        risk: 'R3',
        defaultPolicy: 'ask',
        keywords: ['révoquer', 'invitation', 'annuler', 'supprimer', 'revoke invite'],
        description: "Révoquer une invitation en cours (lien ou e-mail) ; le lien cesse de fonctionner.",
        parameters: z.object({ inviteId: id }),
        mutating: true,
        execute: async ({ orgId, userId, args }) => toToolResult(await revokeOrgInvite(userId, { id: args.inviteId }, orgId)),
    },

    // ── Rôles et permissions ─────────────────────────────────────────────────
    {
        ...base,
        name: 'create_role',
        thirdPartyText: false,
        risk: 'RP',
        defaultPolicy: 'ask',
        keywords: ['rôle', 'créer', 'permissions', 'create role'],
        description: "Créer un rôle personnalisé. Ne peut jamais accorder ORG_AI, ORG_ROLES ni ORG_WEBHOOKS (refus `tool_forbidden_grant`).",
        parameters: z.object({
            name: z.string().min(1).max(32),
            color: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
            permissions: z.partialRecord(permissionSchema, permissionValueSchema).optional(),
        }),
        mutating: true,
        execute: async ({ orgId, userId, args }) =>
            toToolResult(await createRole(userId, orgId, args, AGENT), (r) => ({ id: r.id, name: r.name, position: r.position })),
    },
    {
        ...base,
        name: 'update_role',
        thirdPartyText: false,
        risk: 'RP',
        defaultPolicy: 'ask',
        keywords: ['rôle', 'modifier', 'permissions', 'update role'],
        description: "Modifier un rôle (nom, couleur, permissions). Ne peut jamais accorder ORG_AI, ORG_ROLES ni ORG_WEBHOOKS, ni lever un refus qui les bloque (refus `tool_forbidden_grant`) ; en retirer reste possible.",
        parameters: z.object({
            roleId: id,
            name: z.string().min(1).max(32).optional(),
            color: z.string().regex(/^#[0-9a-fA-F]{6}$/).optional(),
            permissions: z.partialRecord(permissionSchema, permissionValueSchema).optional(),
        }),
        mutating: true,
        execute: async ({ orgId, userId, args }) => {
            const { roleId, ...body } = args;
            return toToolResult(await updateRole(userId, orgId, roleId, body, AGENT), (r) => ({ id: r?.id, name: r?.name }));
        },
    },
    {
        ...base,
        name: 'reorder_roles',
        thirdPartyText: false,
        risk: 'RP',
        defaultPolicy: 'ask',
        keywords: ['rôles', 'hiérarchie', 'ordre', 'réordonner', 'reorder roles'],
        description: "Changer la hiérarchie des rôles : la liste des identifiants, du plus haut au plus bas. Ne déplace jamais OWNER ni ADMIN.",
        parameters: z.object({ order: z.array(id).max(100) }),
        mutating: true,
        execute: async ({ orgId, userId, args }) => toToolResult(await reorderRoles(userId, orgId, { roleIds: args.order }, AGENT)),
    },
    {
        ...base,
        name: 'delete_role',
        thirdPartyText: false,
        risk: 'R3',
        defaultPolicy: 'ask',
        keywords: ['rôle', 'supprimer', 'delete role'],
        description: "Supprimer un rôle personnalisé (jamais un rôle système).",
        parameters: z.object({ roleId: id }),
        mutating: true,
        execute: async ({ orgId, userId, args }) => toToolResult(await deleteRole(userId, orgId, args.roleId, AGENT), () => ({ deletedRoleId: args.roleId })),
    },
    {
        ...base,
        name: 'add_role_member',
        thirdPartyText: false,
        risk: 'RP',
        defaultPolicy: 'ask',
        keywords: ['rôle', 'donner', 'attribuer', 'ajouter', 'membre', 'assign role'],
        description: "Donner un rôle à des membres. Refus `tool_forbidden_grant` si le rôle accorde ORG_AI, ORG_ROLES ou ORG_WEBHOOKS.",
        parameters: z.object({ roleId: id, userIds: z.array(id).min(1).max(100) }),
        mutating: true,
        execute: async ({ orgId, userId, args }) => {
            const members = await resolveMembers(orgId, args.userIds);
            if (!members.ok) return toToolResult(members);
            const done: string[] = [];
            for (const m of members.data) {
                const outcome = await assignRoleMember(userId, orgId, args.roleId, { memberId: m.memberId }, AGENT);
                if (!outcome.ok) return partialFailure(outcome, done);
                done.push(m.userId);
            }
            return ok({ assigned: done });
        },
    },
    {
        ...base,
        name: 'remove_role_member',
        thirdPartyText: false,
        risk: 'RP',
        defaultPolicy: 'ask',
        keywords: ['rôle', 'retirer', 'membre', 'remove role'],
        description: "Retirer un rôle à des membres (refus `tool_forbidden_grant` si cela lève un refus sur ORG_AI, ORG_ROLES ou ORG_WEBHOOKS).",
        parameters: z.object({ roleId: id, userIds: z.array(id).min(1).max(100) }),
        mutating: true,
        execute: async ({ orgId, userId, args }) => {
            const members = await resolveMembers(orgId, args.userIds);
            if (!members.ok) return toToolResult(members);
            const done: string[] = [];
            for (const m of members.data) {
                const outcome = await removeRoleMember(userId, orgId, args.roleId, m.memberId, AGENT);
                if (!outcome.ok) return partialFailure(outcome, done);
                done.push(m.userId);
            }
            return ok({ removed: done });
        },
    },
    {
        ...base,
        name: 'set_member_role',
        thirdPartyText: false,
        risk: 'RP',
        defaultPolicy: 'ask',
        keywords: ['rôle', 'changer', 'membre', 'promouvoir', 'set role'],
        description: "Définir le rôle d'un membre : REMPLACE tous ses rôles par celui-ci. Refus `tool_forbidden_grant` si le rôle accorde ORG_AI, ORG_ROLES ou ORG_WEBHOOKS.",
        parameters: z.object({ userId: id, roleId: id }),
        mutating: true,
        execute: async ({ orgId, userId, args }) => {
            const memberId = (await orgMemberIdsOf(orgId, [args.userId])).get(args.userId);
            if (!memberId) return fail(404, 'Membre introuvable');
            return toToolResult(await setMemberRoles(userId, orgId, memberId, [args.roleId], AGENT));
        },
    },
    {
        ...base,
        name: 'set_permissions',
        thirdPartyText: false,
        risk: 'RP',
        defaultPolicy: 'ask',
        keywords: ['permissions', 'droits', 'espace', 'dossier', 'fichier', 'surcharges', 'set permissions'],
        description: "Régler les permissions d'un espace, d'un dossier (`folderId`) ou d'un fichier (`fileId`). REMPLACE toutes les surcharges de la cible : lire `get_permissions` d'abord et renvoyer la liste complète.",
        parameters: z.object({ spaceId: id, folderId: id.optional(), fileId: id.optional(), overrides: z.array(overrideSchema).max(100) }),
        mutating: true,
        execute: async ({ orgId, userId, args }) => {
            const body = { overrides: args.overrides };
            const outcome = args.fileId
                ? await setFileOverrides(userId, orgId, args.fileId, body, AGENT)
                : args.folderId
                    ? await setFolderOverrides(userId, orgId, args.spaceId, args.folderId, body, AGENT)
                    : await setSpaceOverrides(userId, orgId, args.spaceId, body, AGENT);
            return toToolResult(outcome, (rows) => ({ overrideCount: rows.length }));
        },
    },
];
