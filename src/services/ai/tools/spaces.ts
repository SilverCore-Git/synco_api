import { z } from 'zod';
import {
    createSpaceMeta, updateSpaceMeta, getSpace, removeSpaceMembers, leaveSpace, deleteSpace, ensureSpaceInOrg,
} from '../../spacesService.js';
import { getStats, STATS_KINDS } from '../../statsService.js';
import { ok, type ServiceResult } from '../serviceResult.js';
import { listSpaces } from '../../orgInfoService.js';
import type { ToolSpec } from '../toolSpec.js';

const id = z.string().min(1).max(64);

/** Garde d'org (l'identifiant vient du modèle, audit QI8), puis l'appel au service. */
async function inSpace<T>(orgId: string, spaceId: string, run: () => Promise<ServiceResult<T>>): Promise<ServiceResult<T>> {
    const guard = await ensureSpaceInOrg(orgId, spaceId);
    return guard.ok ? run() : guard;
}

/** Listes plafonnées (une org compte des centaines de membres) : détail par membre limité, le reste signalé par `<clé>Truncated`. */
const STATS_LIST_MAX: Record<string, number> = { members: 20 };
const STATS_LIST_DEFAULT_MAX = 50;

export function truncateStats(data: unknown): unknown {
    if (typeof data !== 'object' || data === null || Array.isArray(data)) return data;
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(data)) {
        const max = STATS_LIST_MAX[key] ?? STATS_LIST_DEFAULT_MAX;
        if (Array.isArray(value) && value.length > max) {
            out[key] = value.slice(0, max);
            out[`${key}Truncated`] = true;
        } else out[key] = value;
    }
    return out;
}

interface SpaceLike {
    id: string; orgId: string; name: string; logo: string; ownerId: string; membersId: string[];
    categories: Array<{ id: string; index: number; name: string }>;
    threads: Array<{ id: string; name: string; type: string; categoryId: string; isPrivate: boolean; isReadOnly: boolean }>;
}

/** Espace sans listes de membres (une org compte des centaines de membres) : effectifs seulement. */
function compactSpace(space: SpaceLike) {
    return {
        id: space.id, orgId: space.orgId, name: space.name, logo: space.logo, ownerId: space.ownerId,
        memberCount: space.membersId.length,
        categories: space.categories.map(c => ({ id: c.id, index: c.index, name: c.name })),
        threads: space.threads.map(t => ({ id: t.id, name: t.name, type: t.type, categoryId: t.categoryId, isPrivate: t.isPrivate, isReadOnly: t.isReadOnly })),
    };
}

export const spacesTools: ToolSpec[] = [
    {
        name: 'create_space',
        thirdPartyText: false,
        domain: 'spaces',
        risk: 'R1',
        defaultPolicy: 'ask',
        keywords: ['espace', 'créer', 'nouveau', 'workspace', 'space'],
        core: false,
        runtime: 'yes',
        description: "Créer un nouvel espace de travail dans l'organisation courante.",
        parameters: z.object({
            name: z.string().min(1).max(255),
            logo: z.string().optional().describe(
                "Soit le nom d'une icône Bootstrap Icons (ex: bi-folder, bi-star, bi-rocket) en solution rapide, "
                + "soit l'identifiant temporaire renvoyé par l'outil 'request_image_upload' (ex: 'img_12345') si "
                + "l'utilisateur veut une image personnalisée pour ce logo — dans ce cas, appelle "
                + "'request_image_upload' AVANT 'create_space' et réutilise l'identifiant obtenu ici."
            ),
        }),
        category: 'server',
        mutating: true,
        execute: async ({ orgId, userId, args }) =>
            createSpaceMeta(userId, orgId, { name: args.name, logo: args.logo }),
    },
    {
        name: 'list_spaces',
        thirdPartyText: true,
        untrusted: 'space',
        domain: 'spaces',
        risk: 'R0',
        defaultPolicy: 'auto',
        keywords: ['espaces', 'lister', 'workspaces'],
        core: true,
        runtime: 'yes',
        description: "Lister les espaces de travail existants dans l'organisation.",
        parameters: z.object({}),
        category: 'server',
        mutating: false,
        execute: async ({ orgId, userId }) => listSpaces(userId, orgId),
        // Au modèle : l'identifiant et le nom ; l'icône seulement si c'est un nom Bootstrap (un logo importé est une
        // image base64 de plusieurs centaines de milliers de caractères). L'app garde le résultat complet.
        modelView: (spaces: Array<{ id: string; name: string; logo?: string | null }>) => spaces.map((sp) => ({
            id: sp.id, name: sp.name, ...(sp.logo?.startsWith('bi-') ? { icon: sp.logo } : {}),
        })),
    },
    {
        name: 'update_space',
        thirdPartyText: true,
        untrusted: 'space',
        domain: 'spaces',
        risk: 'R2',
        defaultPolicy: 'ask',
        keywords: ['espace', 'renommer', 'logo', 'icône', 'modifier'],
        core: false,
        runtime: 'yes',
        description: "Renommer un espace de travail existant ou changer son icône.",
        parameters: z.object({
            spaceId: z.string(),
            name: z.string().optional(),
            logo: z.string().optional().describe(
                "Soit le nom d'une icône Bootstrap Icons (ex: bi-folder, bi-star), soit l'identifiant temporaire "
                + "renvoyé par 'request_image_upload' si l'utilisateur veut une image personnalisée."
            ),
        }),
        category: 'server',
        mutating: true,
        execute: async ({ orgId, userId, args }) =>
            inSpace(orgId, args.spaceId, async () => {
                const result = await updateSpaceMeta(userId, args.spaceId, { name: args.name, logo: args.logo });
                return result.ok ? ok(compactSpace(result.data as SpaceLike)) : result;
            }),
    },
    {
        name: 'get_space',
        thirdPartyText: true,
        untrusted: 'space',
        domain: 'spaces',
        risk: 'R0',
        defaultPolicy: 'auto',
        keywords: ['espace', 'détail', 'catégories', 'salons', 'membres', 'modules', 'space'],
        core: false,
        runtime: 'yes',
        description: "Lire un espace : propriétaire, nombre de membres, catégories et salons visibles.",
        parameters: z.object({ spaceId: id }),
        category: 'server',
        mutating: false,
        execute: async ({ orgId, userId, args }) =>
            inSpace(orgId, args.spaceId, async () => {
                const result = await getSpace(userId, args.spaceId);
                return result.ok ? ok(compactSpace(result.data as SpaceLike)) : result;
            }),
    },
    {
        name: 'remove_space_members',
        thirdPartyText: false,
        domain: 'spaces',
        risk: 'RP',
        defaultPolicy: 'ask',
        keywords: ['espace', 'retirer', 'exclure', 'membres', 'accès', 'remove'],
        core: false,
        runtime: 'yes',
        description: "Retirer des membres d'un espace (ils perdent l'accès à ses salons et ses clés côté serveur). Limite : le retiré garde les clés déjà déchiffrées, seul l'accès serveur est coupé ; aucune rotation de clé n'est faite. Réservé au propriétaire de l'espace.",
        parameters: z.object({ spaceId: id, userIds: z.array(id).min(1).max(100) }),
        category: 'server',
        mutating: true,
        execute: async ({ orgId, userId, args }) =>
            inSpace(orgId, args.spaceId, async () => {
                const result = await removeSpaceMembers(userId, args.spaceId, args.userIds);
                return result.ok ? ok({ memberCount: result.data.membersId.length }) : result;
            }),
    },
    {
        name: 'leave_space',
        thirdPartyText: false,
        domain: 'spaces',
        risk: 'R3',
        defaultPolicy: 'ask',
        keywords: ['espace', 'quitter', 'partir', 'leave'],
        core: false,
        runtime: 'yes',
        description: "Quitter un espace : l'utilisateur perd l'accès à ses salons et à leurs clés. Impossible pour le propriétaire.",
        parameters: z.object({ spaceId: id }),
        category: 'server',
        mutating: true,
        execute: async ({ orgId, userId, args }) =>
            inSpace(orgId, args.spaceId, async () => {
                const result = await leaveSpace(userId, args.spaceId);
                return result.ok ? ok({ left: true }) : result;
            }),
    },
    {
        name: 'delete_space',
        thirdPartyText: false,
        domain: 'spaces',
        risk: 'R3',
        defaultPolicy: 'ask',
        keywords: ['espace', 'supprimer', 'effacer', 'delete'],
        core: false,
        runtime: 'yes',
        description: "Supprimer un espace, ses catégories, ses salons et leurs messages. Les fichiers du gestionnaire de fichiers de l'espace sont conservés.",
        parameters: z.object({ spaceId: id }),
        category: 'server',
        mutating: true,
        execute: async ({ orgId, userId, args }) =>
            inSpace(orgId, args.spaceId, async () => {
                const result = await deleteSpace(userId, args.spaceId, { deleteFiles: false });
                return result.ok ? ok({ deleted: true }) : result;
            }),
    },
    {
        name: 'get_stats',
        thirdPartyText: true,
        untrusted: 'stats',
        domain: 'spaces',
        risk: 'R0',
        defaultPolicy: 'auto',
        keywords: [
            'statistiques', 'stats', 'activité', 'tâches', 'fichiers', 'messages', 'agenda', 'événements', 'réunions',
            'tableaux blancs', 'consommation', 'jetons', 'membres actifs', 'volume', 'tendance', 'analytics', 'usage', 'tokens',
        ],
        core: false,
        runtime: 'yes',
        description: [
            "Statistiques de Paramètres › Statistiques, avec les droits de l'utilisateur : celles de l'organisation demandent la permission « statistiques de l'organisation », celles d'un espace la permission « statistiques de l'espace » ; le détail des autres membres n'est rendu qu'à qui le voit dans l'app.",
            "kind : `scopes` (portées que l'utilisateur peut consulter : à appeler d'abord en cas de doute), `overview` (membres actifs, espaces les plus actifs), `tasks`, `files`, `messages`, `agenda`, `ai` (consommation Synco AI : requêtes, jetons, conversations) et `whiteboards` ; `ai` et `whiteboards` n'existent qu'à l'échelle de l'organisation.",
            "Période : 30 derniers jours par défaut, deux ans au plus ; `previous` compare à la période précédente de même durée. Un refus (permission, module désactivé) se rapporte tel quel à l'utilisateur, sans chercher à le contourner.",
        ].join(' '),
        parameters: z.object({
            kind: z.enum(STATS_KINDS),
            scope: z.enum(['org', 'space']).optional().describe("Absent : l'organisation, ou l'espace si spaceId est donné."),
            spaceId: id.optional(),
            from: z.iso.datetime().optional(),
            to: z.iso.datetime().optional(),
            timezone: z.string().max(64).optional().describe('Fuseau IANA des tranches, Europe/Paris par défaut.'),
            memberIds: z.array(id).min(1).max(100).optional().describe('Restreindre à ces membres.'),
        }),
        category: 'server',
        mutating: false,
        execute: async ({ orgId, userId, args }) => {
            const result = await getStats(userId, orgId, args);
            return result.ok ? ok(args.kind === 'scopes' ? result.data : truncateStats(result.data)) : result;
        },
    },
];
