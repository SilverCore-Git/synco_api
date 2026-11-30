import { z } from 'zod';
import { listThreads } from '../../orgInfoService.js';
import { ensureSpaceInOrg } from '../../spacesService.js';
import {
    listOrgCategories, listSpaceCategories, updateCategory, deleteCategory, ensureCategoryInOrg,
} from '../../categoriesService.js';
import { getThread, updateThread, deleteThread, removeThreadMembers, ensureThreadInOrg } from '../../threadsService.js';
import {
    createThreadInvite, listThreadInvites, listMyThreadInvitesInOrg, revokeThreadInvite, ensureInviteInOrg,
} from '../../threadInvitesService.js';
import { getItemAccess, setItemAccess } from '../../itemAccessService.js';
import { ok, type ServiceResult } from '../serviceResult.js';
import type { ToolSpec } from '../toolSpec.js';

const id = z.string().min(1).max(64);

/** Garde d'org (l'identifiant vient du modèle, audit QI8), puis l'appel au service. */
async function guarded<T>(guard: Promise<ServiceResult<null>>, run: () => Promise<ServiceResult<T>>): Promise<ServiceResult<T>> {
    const g = await guard;
    return g.ok ? run() : g;
}

/** Salon sans listes de membres (une org compte des centaines de membres) : effectifs seulement. */
function compactThread(t: { id: string; name: string; type: string; categoryId: string; index: number; ownerId: string; isPrivate: boolean; isReadOnly: boolean; membersId: string[]; writersId: string[]; workspaceId?: string }) {
    return {
        id: t.id, name: t.name, type: t.type, categoryId: t.categoryId, index: t.index, ownerId: t.ownerId,
        spaceId: t.workspaceId ?? null, isPrivate: t.isPrivate, isReadOnly: t.isReadOnly,
        memberCount: t.membersId.length, writerCount: t.writersId.length,
    };
}

/** Le code complet d'une invitation donne accès au salon : jamais renvoyé au modèle par la liste (L14 §8.6). */
function maskCode(code: string): string {
    return `${code.slice(0, 4)}…`;
}

function compactInvite(i: { id: string; code: string; threadId: string; creatorId: string; expiresAt: Date; maxUses: number | null; uses: number }) {
    return { id: i.id, codePrefix: maskCode(i.code), threadId: i.threadId, creatorId: i.creatorId, expiresAt: i.expiresAt.toISOString(), maxUses: i.maxUses, uses: i.uses };
}

/** Niveaux d'accès listés individuellement au plus : une org compte des centaines de membres, pas de rangée par membre. */
const ACCESS_ROWS_MAX = 50;

export const threadsTools: ToolSpec[] = [
    {
        name: 'create_thread',
        thirdPartyText: false,
        domain: 'threads',
        risk: 'R1',
        defaultPolicy: 'ask',
        keywords: ['salon', 'créer', 'discussion', 'vocal', 'textuel'],
        core: true,
        runtime: 'yes',
        description: "Créer un ou plusieurs salons de discussion (textuel sécurisé ou vocal) dans un espace existant, ou à la racine de l'organisation.",
        parameters: z.object({
            threads: z.array(z.object({
                name: z.string().min(1),
                type: z.enum(['text', 'voice']),
                spaceId: z.string().optional(),
            })).min(1),
        }),
        category: 'client',
        mutating: true,
    },
    {
        name: 'list_threads',
        thirdPartyText: true,
        untrusted: 'thread',
        domain: 'threads',
        risk: 'R0',
        defaultPolicy: 'auto',
        keywords: ['salons', 'lister', 'canaux'],
        core: true,
        runtime: 'yes',
        description: "Lister les salons (textuels ou vocaux) d'un espace, ou les salons publics de l'accueil de l'organisation si aucun espace n'est précisé.",
        parameters: z.object({ spaceId: z.string().optional() }),
        category: 'server',
        mutating: false,
        execute: async ({ orgId, userId, args }) => listThreads(userId, orgId, args.spaceId),
    },
    {
        name: 'list_categories',
        thirdPartyText: true,
        untrusted: 'category',
        domain: 'threads',
        risk: 'R0',
        defaultPolicy: 'auto',
        keywords: ['catégories', 'catégorie', 'salons', 'lister', 'categories'],
        core: false,
        runtime: 'yes',
        description: "Lister les catégories de salons d'un espace, ou de l'accueil de l'organisation si aucun espace n'est précisé.",
        parameters: z.object({ spaceId: id.optional() }),
        category: 'server',
        mutating: false,
        execute: async ({ orgId, userId, args }) => {
            const result = args.spaceId
                ? await guarded(ensureSpaceInOrg(orgId, args.spaceId), () => listSpaceCategories(userId, args.spaceId))
                : await listOrgCategories(userId, orgId);
            return result.ok ? ok(result.data.map(c => ({ id: c.id, index: c.index, name: c.name }))) : result;
        },
    },
    {
        name: 'update_category',
        thirdPartyText: false,
        domain: 'threads',
        risk: 'R2',
        defaultPolicy: 'ask',
        keywords: ['catégorie', 'renommer', 'déplacer', 'ordre', 'modifier'],
        core: false,
        runtime: 'yes',
        description: "Renommer une catégorie de salons ou changer sa position.",
        parameters: z.object({ categoryId: id, name: z.string().min(1).max(255).optional(), index: z.number().int().min(0).optional() }),
        category: 'server',
        mutating: true,
        execute: async ({ orgId, userId, args }) =>
            guarded(ensureCategoryInOrg(orgId, args.categoryId), async () => {
                const result = await updateCategory(userId, args.categoryId, { name: args.name, index: args.index });
                return result.ok ? ok({ id: result.data.id, name: result.data.name, index: result.data.index }) : result;
            }),
    },
    {
        name: 'delete_category',
        thirdPartyText: false,
        domain: 'threads',
        risk: 'R4',
        defaultPolicy: 'ask',
        keywords: ['catégorie', 'supprimer', 'effacer', 'delete'],
        core: false,
        runtime: 'yes',
        description: "Supprimer une catégorie ET tous les salons qu'elle contient, avec leurs messages et leurs pièces jointes (suppression en cascade, irréversible). Le résultat donne le nombre de salons supprimés.",
        parameters: z.object({ categoryId: id }),
        category: 'server',
        mutating: true,
        execute: async ({ orgId, userId, args }) =>
            guarded(ensureCategoryInOrg(orgId, args.categoryId), async () => {
                const result = await deleteCategory(userId, args.categoryId);
                return result.ok ? ok({ deleted: true, threadsDeleted: result.data.threadsDeleted }) : result;
            }),
    },
    {
        name: 'get_thread',
        thirdPartyText: true,
        untrusted: 'thread',
        domain: 'threads',
        risk: 'R0',
        defaultPolicy: 'auto',
        keywords: ['salon', 'détail', 'catégorie', 'privé', 'accès', 'thread'],
        core: false,
        runtime: 'yes',
        description: "Lire un salon : nom, type, catégorie, confidentialité et nombre de membres.",
        parameters: z.object({ threadId: id }),
        category: 'server',
        mutating: false,
        execute: async ({ orgId, userId, args }) =>
            guarded(ensureThreadInOrg(orgId, args.threadId), async () => {
                const result = await getThread(userId, args.threadId);
                return result.ok ? ok(compactThread(result.data)) : result;
            }),
    },
    {
        name: 'update_thread',
        thirdPartyText: true,
        untrusted: 'thread',
        domain: 'threads',
        risk: 'R2',
        defaultPolicy: 'ask',
        keywords: ['salon', 'renommer', 'déplacer', 'catégorie', 'modifier'],
        core: false,
        runtime: 'yes',
        description: "Renommer un salon ou le déplacer dans une autre catégorie du même espace.",
        parameters: z.object({ threadId: id, name: z.string().min(1).max(255).optional(), categoryId: id.optional() }),
        category: 'server',
        mutating: true,
        execute: async ({ orgId, userId, args }) =>
            guarded(ensureThreadInOrg(orgId, args.threadId), async () => {
                if (args.name === undefined && args.categoryId === undefined) {
                    return { ok: false as const, status: 400, error: 'Rien à modifier : précise name ou categoryId.' };
                }
                const result = await updateThread(userId, args.threadId, { name: args.name, categoryId: args.categoryId }, { expectedOrgId: orgId });
                return result.ok ? ok(compactThread(result.data)) : result;
            }),
    },
    {
        // Catégorie 'client' : la clé du salon est scellée pour chaque nouveau membre, côté appareil (kind
        // `thread.add_members`, 12 §4.2) ou, en mode autonome, par le worker du runtime sous une délégation qui
        // porte l'entrée `thread:<id>` (`POST /e2ee/threads/:threadId/members`, L15-rt). Jamais `auto` (RP, PC86).
        name: 'add_thread_members',
        thirdPartyText: false,
        domain: 'threads',
        risk: 'RP',
        defaultPolicy: 'ask',
        keywords: ['salon', 'privé', 'ajouter', 'accès', 'membres', 'inviter', 'donner'],
        core: false,
        runtime: 'yes',
        description: "Donner accès à un salon privé à des membres de l'organisation (la clé du salon est scellée pour chacun). "
            + "1 à 100 membres ; un membre sans clé de chiffrement publiée fait échouer l'action. Utilise list_members pour connaître les identifiants.",
        parameters: z.object({ threadId: id, userIds: z.array(id).min(1).max(100) })
            .refine(a => new Set(a.userIds).size === a.userIds.length, { message: 'userIds : identifiants uniques', path: ['userIds'] }),
        category: 'client',
        mutating: true,
    },
    {
        name: 'remove_thread_members',
        thirdPartyText: true,
        untrusted: 'thread',
        domain: 'threads',
        risk: 'RP',
        defaultPolicy: 'ask',
        keywords: ['salon', 'privé', 'retirer', 'accès', 'membres', 'exclure'],
        core: false,
        runtime: 'yes',
        description: "Retirer l'accès de membres à un salon privé (leurs clés du salon sont supprimées côté serveur). Limite : le retiré garde la clé déjà déchiffrée, seul l'accès serveur est coupé ; aucune rotation de clé n'est faite. Le propriétaire du salon ne peut pas être retiré.",
        parameters: z.object({ threadId: id, userIds: z.array(id).min(1).max(100) }),
        category: 'server',
        mutating: true,
        execute: async ({ orgId, userId, args }) =>
            guarded(ensureThreadInOrg(orgId, args.threadId), async () => {
                const result = await removeThreadMembers(userId, args.threadId, args.userIds);
                return result.ok ? ok(compactThread(result.data)) : result;
            }),
    },
    {
        name: 'delete_thread',
        thirdPartyText: false,
        domain: 'threads',
        risk: 'R3',
        defaultPolicy: 'ask',
        keywords: ['salon', 'supprimer', 'effacer', 'delete'],
        core: false,
        runtime: 'yes',
        description: "Supprimer un salon, ses messages et ses pièces jointes.",
        parameters: z.object({ threadId: id }),
        category: 'server',
        mutating: true,
        execute: async ({ orgId, userId, args }) =>
            guarded(ensureThreadInOrg(orgId, args.threadId), async () => {
                const result = await deleteThread(userId, args.threadId, { expectedOrgId: orgId });
                return result.ok ? ok({ deleted: true }) : result;
            }),
    },
    {
        name: 'create_thread_invite',
        thirdPartyText: false,
        domain: 'threads',
        risk: 'R4',
        defaultPolicy: 'ask',
        keywords: ['salon', 'vocal', 'invitation', 'lien', 'inviter', 'partager'],
        core: false,
        runtime: 'yes',
        description: "Créer un lien d'invitation (24 h par défaut, 30 jours au plus) vers un salon vocal : toute personne qui reçoit le lien peut rejoindre l'appel. Le code complet est renvoyé dans le résultat : il sera donc visible du modèle.",
        parameters: z.object({ threadId: id, expiresInHours: z.number().int().min(1).max(720).optional(), maxUses: z.number().int().min(1).max(1000).optional() }),
        category: 'server',
        mutating: true,
        execute: async ({ orgId, userId, args }) =>
            guarded(ensureThreadInOrg(orgId, args.threadId), async () => {
                const result = await createThreadInvite(userId, args.threadId, { expiresIn: args.expiresInHours, maxUses: args.maxUses });
                if (!result.ok) return result;
                const { invite } = result.data;
                return ok({ ...compactInvite(invite), code: invite.code });
            }),
    },
    {
        name: 'list_thread_invites',
        thirdPartyText: false,
        domain: 'threads',
        risk: 'R0',
        defaultPolicy: 'auto',
        keywords: ['salon', 'invitations', 'liens', 'lister', 'vocal'],
        core: false,
        runtime: 'yes',
        description: "Lister les liens d'invitation actifs d'un salon, ou les siens tous salons confondus si aucun salon n'est précisé. Les codes ne sont jamais montrés en entier.",
        parameters: z.object({ threadId: id.optional() }),
        category: 'server',
        mutating: false,
        execute: async ({ orgId, userId, args }) => {
            const result = args.threadId
                ? await guarded(ensureThreadInOrg(orgId, args.threadId), () => listThreadInvites(userId, args.threadId))
                : await listMyThreadInvitesInOrg(userId, orgId);
            return result.ok ? ok({ invites: result.data.invites.map(compactInvite) }) : result;
        },
    },
    {
        name: 'revoke_thread_invite',
        thirdPartyText: false,
        domain: 'threads',
        risk: 'R3',
        defaultPolicy: 'ask',
        keywords: ['salon', 'invitation', 'révoquer', 'supprimer', 'lien'],
        core: false,
        runtime: 'yes',
        description: "Révoquer un lien d'invitation à un salon : il cesse de fonctionner immédiatement. Réservé au créateur du lien, au propriétaire du salon ou à un porteur de SHARE.",
        parameters: z.object({ inviteId: id }),
        category: 'server',
        mutating: true,
        execute: async ({ orgId, userId, args }) =>
            guarded(ensureInviteInOrg(orgId, args.inviteId), async () => {
                const result = await revokeThreadInvite(userId, args.inviteId);
                return result.ok ? ok({ revoked: true }) : result;
            }),
    },
    {
        name: 'get_item_access',
        thirdPartyText: false,
        domain: 'threads',
        risk: 'R0',
        defaultPolicy: 'auto',
        keywords: ['accès', 'fichier', 'dossier', 'permissions', 'qui peut', 'droits'],
        core: false,
        runtime: 'yes',
        description: "Voir qui a accès à un fichier ou à un dossier d'espace : effectifs par niveau (none, read, write) et membres dont l'accès est réglé individuellement.",
        parameters: z.object({ kind: z.enum(['file', 'folder']), itemId: id }),
        category: 'server',
        mutating: false,
        execute: async ({ orgId, userId, args }) => {
            const result = await getItemAccess(userId, orgId, args.kind, args.itemId);
            if (!result.ok) return result;
            const counts = { none: 0, read: 0, write: 0 };
            for (const m of result.data.members) counts[m.effective] += 1;
            const explicit = result.data.members.filter(m => m.override !== null || m.locked !== null);
            return ok({
                canManage: result.data.canManage,
                memberCount: result.data.members.length,
                counts,
                individual: explicit.slice(0, ACCESS_ROWS_MAX).map(m => ({ userId: m.userId, override: m.override, effective: m.effective, locked: m.locked })),
                individualTruncated: explicit.length > ACCESS_ROWS_MAX,
            });
        },
    },
    {
        name: 'set_item_access',
        thirdPartyText: false,
        domain: 'threads',
        risk: 'RP',
        defaultPolicy: 'ask',
        keywords: ['accès', 'fichier', 'dossier', 'permissions', 'droits', 'partager', 'restreindre'],
        core: false,
        runtime: 'yes',
        description: "Régler l'accès de membres à un fichier ou à un dossier d'espace : none (aucun), read (lecture), write (lecture et modification) ou inherit (revenir aux droits hérités).",
        parameters: z.object({
            kind: z.enum(['file', 'folder']),
            itemId: id,
            entries: z.array(z.object({ userId: id, level: z.enum(['none', 'read', 'write', 'inherit']) })).min(1).max(100),
        }),
        category: 'server',
        mutating: true,
        execute: async ({ orgId, userId, args }) => {
            const result = await setItemAccess(userId, orgId, args.kind, args.itemId, args.entries);
            return result.ok ? ok({ updated: args.entries.length }) : { ok: false as const, status: result.status, error: result.error };
        },
    },
];
