import { z } from 'zod';
import { ok, fail, type ServiceResult } from '../serviceResult.js';
import type { ToolExecutionContext, ToolSpec } from '../toolSpec.js';
import { addReaction, ensureMessageInOrg, listReactions, removeReaction, type GroupedReactions, type ReactionChange } from '../../reactionsService.js';
import { deleteDmMessage, deleteThreadMessage, ensureDmPeerInOrg, listRecentDmsInOrg } from '../../messagesService.js';

/**
 * Domaine `messages` (catalogue L14 §2.5, §3.7 ; 12 §4.2, §4.3, §10.7) : messages de salon, réactions, MP.
 *
 * Le contenu est E2EE : lire, écrire et modifier un message sont des outils `client` (appareil, ou worker du
 * runtime sous délégation pour un salon) portés par les kinds `message.send`, `message.edit`, `dm.send`,
 * `dm.edit` du plan d'action. Les outils `server` (suppression, réactions, liste des MP) appellent le service que
 * la route ou le socket appelle aussi, mêmes droits ; chaque identifiant venu du modèle est recoupé avec l'org de
 * la conversation, et un message introuvable, d'une autre org ou interdit répond le même 403.
 *
 * MP (EX-13) : jamais par le runtime. Les outils MP sont `device_only` (contrôle `registryProblems`) ; une réaction
 * à un MP appelée par le runtime est refusée.
 *
 * Exclus, sans outil (PC87) : clés de salon et de MP (EX-1, M15), aperçu de lien (EX-14, M16).
 */

const id = z.string().min(1).max(64);
const text = z.string().min(1).max(8000);
const emoji = z.string().min(1).max(16);
const target = z.enum(['message', 'dm']);
/** Mentions par message envoyé par l'agent : chaque mention notifie un membre. */
const MAX_MENTIONS = 10;
/** Membres listés par émoji au plus : une réaction peut venir de centaines de membres (orgs de 1000+). */
const USERS_PER_EMOJI = 20;

function run<S extends z.ZodTypeAny>(
    schema: S,
    fn: (ctx: ToolExecutionContext, args: z.infer<S>) => Promise<ServiceResult<unknown>>,
): (ctx: ToolExecutionContext) => Promise<ServiceResult<unknown>> {
    return async (ctx) => {
        const parsed = schema.safeParse(ctx.args);
        if (!parsed.success) return fail(400, 'Paramètres invalides.');
        return fn(ctx, parsed.data);
    };
}

/** Garde d'org selon la cible ; un MP n'est jamais accessible au runtime (EX-13). */
async function guardTarget(ctx: ToolExecutionContext, t: 'message' | 'dm', messageId: string): Promise<ServiceResult<null>> {
    if (t === 'dm') {
        if (ctx.runtime) return fail(403, 'Les messages privés ne sont pas accessibles au runtime (EX-13).');
        return ensureDmPeerInOrg(ctx.orgId, ctx.userId, messageId);
    }
    return ensureMessageInOrg(ctx.orgId, messageId);
}

const boundedReactions = (g: GroupedReactions) => Object.entries(g).map(([e, r]) => ({
    emoji: e,
    count: r.count,
    users: r.users.slice(0, USERS_PER_EMOJI).map(u => ({ id: u.id, name: u.name })),
    truncated: r.users.length > USERS_PER_EMOJI,
}));

const changeView = (c: ReactionChange) => ({ action: c.action, emoji: c.emoji, reactions: boundedReactions(c.reactions) });

const reactionParams = z.object({ target, messageId: id, emoji });

export const messagesTools: ToolSpec[] = [
    // --- Lecture (client : déchiffrée sur l'appareil, ou par le worker sous délégation, 12 §5.1) ---
    {
        name: 'read_thread_messages',
        thirdPartyText: true,
        untrusted: 'message',
        domain: 'messages',
        risk: 'R0',
        defaultPolicy: 'auto',
        keywords: ['messages', 'lire', 'salon', 'discussion', 'historique', 'read', 'thread', 'conversation'],
        core: false,
        runtime: 'yes',
        description: "Lire les messages d'un salon (déchiffrés sur l'appareil, ou par le runtime pour un salon délégué), du plus ancien au plus récent.",
        parameters: z.object({ threadId: id, before: id.optional(), after: id.optional(), limit: z.number().int().min(1).max(100).optional() }),
        category: 'client',
        mutating: false,
    },
    {
        name: 'get_message',
        thirdPartyText: true,
        untrusted: 'message',
        domain: 'messages',
        risk: 'R0',
        defaultPolicy: 'auto',
        keywords: ['message', 'lire', 'réponses', 'fil', 'read', 'replies'],
        core: false,
        runtime: 'yes',
        description: 'Lire un message de salon et son fil de réponses.',
        parameters: z.object({ messageId: id }),
        category: 'client',
        mutating: false,
    },
    // --- Écriture (client, kinds du plan) ---
    {
        name: 'send_message',
        thirdPartyText: false,
        domain: 'messages',
        risk: 'R1',
        defaultPolicy: 'ask',
        keywords: ['envoyer', 'message', 'écrire', 'répondre', 'poster', 'send', 'reply', 'post'],
        core: true,
        runtime: 'yes',
        description: "Écrire un message dans un salon, au nom de l'utilisateur (il porte la mention « avec Synco AI »).",
        parameters: z.object({
            threadId: id,
            text,
            replyTo: id.optional(),
            // 10 mentions au plus par appel (diffusion bornée, consignes L15 ; le kind en admet 50, 12 §4.2).
            mentionUserIds: z.array(id).max(MAX_MENTIONS).optional(),
            fileIds: z.array(id).max(10).optional(),
        }),
        category: 'client',
        mutating: true,
    },
    {
        name: 'edit_message',
        thirdPartyText: false,
        domain: 'messages',
        risk: 'R2',
        defaultPolicy: 'ask',
        keywords: ['modifier', 'message', 'corriger', 'éditer', 'edit', 'fix'],
        core: false,
        runtime: 'yes',
        description: "Modifier un de mes messages de salon (la mention « avec Synco AI » s'y ajoute).",
        parameters: z.object({ messageId: id, text }),
        category: 'client',
        mutating: true,
    },
    {
        name: 'forward_message',
        thirdPartyText: false,
        domain: 'messages',
        risk: 'R1',
        defaultPolicy: 'ask',
        keywords: ['transférer', 'message', 'partager', 'forward', 'share'],
        core: false,
        runtime: 'yes',
        description: 'Transférer un message vers un autre salon, avec un commentaire facultatif (exécuté par l’appareil).',
        parameters: z.object({ messageId: id, toThreadId: id, comment: z.string().max(2000).optional() }),
        category: 'client',
        mutating: true,
    },
    {
        name: 'delete_message',
        thirdPartyText: false,
        domain: 'messages',
        risk: 'R3',
        defaultPolicy: 'ask',
        keywords: ['supprimer', 'message', 'effacer', 'modération', 'delete', 'remove'],
        core: false,
        runtime: 'yes',
        description: 'Supprimer un message de salon (le mien, ou en modération avec la permission de supprimer les messages).',
        parameters: z.object({ messageId: id }),
        category: 'server',
        mutating: true,
        execute: run(z.object({ messageId: id }), async ({ orgId, userId }, a) => {
            const inOrg = await ensureMessageInOrg(orgId, a.messageId);
            if (!inOrg.ok) return inOrg;
            return deleteThreadMessage(userId, a.messageId, { broadcast: true });
        }),
    },
    // --- Réactions (server, non E2EE) ---
    {
        name: 'add_reaction',
        thirdPartyText: true,
        untrusted: 'member',
        domain: 'messages',
        risk: 'R1',
        defaultPolicy: 'ask',
        keywords: ['réaction', 'réagir', 'émoji', 'emoji', 'react', 'like'],
        core: false,
        runtime: 'yes',
        description: "Ajouter une réaction (émoji) à un message de salon ou à un message privé (`target: dm`, appareil seulement). Une réaction déjà posée reste.",
        parameters: reactionParams,
        category: 'server',
        mutating: true,
        execute: run(reactionParams, async (ctx, a) => {
            const g = await guardTarget(ctx, a.target, a.messageId);
            if (!g.ok) return g;
            const r = await addReaction(a.target, ctx.userId, a.messageId, a.emoji);
            return r.ok ? ok(changeView(r.data)) : r;
        }),
    },
    {
        name: 'remove_reaction',
        thirdPartyText: true,
        untrusted: 'member',
        domain: 'messages',
        risk: 'R2',
        defaultPolicy: 'ask',
        keywords: ['réaction', 'retirer', 'émoji', 'emoji', 'unreact'],
        core: false,
        runtime: 'yes',
        description: 'Retirer ma réaction (émoji) d’un message de salon ou d’un message privé.',
        parameters: reactionParams,
        category: 'server',
        mutating: true,
        execute: run(reactionParams, async (ctx, a) => {
            const g = await guardTarget(ctx, a.target, a.messageId);
            if (!g.ok) return g;
            const r = await removeReaction(a.target, ctx.userId, a.messageId, a.emoji);
            return r.ok ? ok(changeView(r.data)) : r;
        }),
    },
    {
        name: 'list_reactions',
        thirdPartyText: true,
        untrusted: 'member',
        domain: 'messages',
        risk: 'R0',
        defaultPolicy: 'auto',
        keywords: ['réactions', 'émoji', 'qui a réagi', 'reactions'],
        core: false,
        runtime: 'yes',
        description: "Voir les réactions d'un message de salon ou d'un message privé (noms limités à 20 par émoji).",
        parameters: z.object({ target, messageId: id }),
        category: 'server',
        mutating: false,
        execute: run(z.object({ target, messageId: id }), async (ctx, a) => {
            const g = await guardTarget(ctx, a.target, a.messageId);
            if (!g.ok) return g;
            const r = await listReactions(a.target, ctx.userId, a.messageId);
            return r.ok ? ok({ reactions: boundedReactions(r.data) }) : r;
        }),
    },
    // --- Messages privés (EX-13 : appareil seulement) ---
    {
        name: 'list_recent_dms',
        thirdPartyText: true,
        untrusted: 'member',
        domain: 'messages',
        risk: 'R0',
        defaultPolicy: 'auto',
        keywords: ['messages privés', 'mp', 'conversations', 'récents', 'dm', 'direct messages'],
        core: false,
        runtime: 'device_only',
        description: "Lister mes conversations privées récentes avec des membres de l'organisation (sans leur contenu).",
        parameters: z.object({}),
        category: 'server',
        mutating: false,
        execute: run(z.object({}), async ({ orgId, userId }) => listRecentDmsInOrg(userId, orgId)),
    },
    {
        name: 'read_dm',
        thirdPartyText: true,
        untrusted: 'message',
        domain: 'messages',
        risk: 'R0',
        defaultPolicy: 'auto',
        keywords: ['message privé', 'mp', 'lire', 'conversation privée', 'dm', 'read'],
        core: false,
        runtime: 'device_only',
        description: "Lire une conversation privée avec un membre (déchiffrée sur l'appareil seulement).",
        parameters: z.object({ peerId: id, before: id.optional(), limit: z.number().int().min(1).max(100).optional() }),
        category: 'client',
        mutating: false,
    },
    {
        name: 'send_dm',
        thirdPartyText: false,
        domain: 'messages',
        risk: 'R1',
        defaultPolicy: 'ask',
        keywords: ['message privé', 'mp', 'envoyer', 'écrire', 'dm', 'send'],
        core: false,
        runtime: 'device_only',
        description: "Envoyer un message privé à un membre, au nom de l'utilisateur (mention « avec Synco AI », appareil seulement).",
        parameters: z.object({ peerId: id, text, fileIds: z.array(id).max(10).optional() }),
        category: 'client',
        mutating: true,
    },
    {
        name: 'edit_dm',
        thirdPartyText: false,
        domain: 'messages',
        risk: 'R2',
        defaultPolicy: 'ask',
        keywords: ['message privé', 'mp', 'modifier', 'corriger', 'dm', 'edit'],
        core: false,
        runtime: 'device_only',
        description: 'Modifier un de mes messages privés (appareil seulement).',
        parameters: z.object({ dmMessageId: id, text }),
        category: 'client',
        mutating: true,
    },
    {
        name: 'delete_dm',
        thirdPartyText: false,
        domain: 'messages',
        risk: 'R3',
        defaultPolicy: 'ask',
        keywords: ['message privé', 'mp', 'supprimer', 'effacer', 'dm', 'delete'],
        core: false,
        runtime: 'device_only',
        description: 'Supprimer un de mes messages privés.',
        parameters: z.object({ dmMessageId: id }),
        category: 'server',
        mutating: true,
        execute: run(z.object({ dmMessageId: id }), async ({ orgId, userId, runtime }, a) => {
            if (runtime) return fail(403, 'Les messages privés ne sont pas accessibles au runtime (EX-13).');
            const g = await ensureDmPeerInOrg(orgId, userId, a.dmMessageId);
            if (!g.ok) return g;
            return deleteDmMessage(userId, a.dmMessageId);
        }),
    },
];
