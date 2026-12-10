import { z } from 'zod';
import { ok, fail, type ServiceResult } from '../serviceResult.js';
import type { ToolExecutionContext, ToolSpec } from '../toolSpec.js';
import { MAX_LISTED_TICKETS, closeOwnTicket, listOwnTickets, reopenOwnTicket } from '../../supportService.js';

/**
 * Domaine `support`, côté DEMANDEUR (catalogue L14 §2.10, §3.12 ; 12 §4.2 ; 03 §2) : mes demandes à l'équipe de Synco.
 *
 * Le support est hors de l'org : écrire au support est sensible (R4). Le contenu d'un ticket est E2EE avec la clé
 * `support:<id>`, que l'appareil détient et que le runtime ne reçoit JAMAIS : lire, ouvrir et répondre sont des outils
 * `client` `device_only` (kinds `support.create`, `support.reply`, exécutés par l'appareil en mode plan comme en mode
 * autonome). Les outils `server` (lister, fermer, rouvrir) appellent les services des routes, mêmes droits : un
 * demandeur ne voit et ne touche QUE ses tickets (un ticket d'un autre répond comme un ticket inexistant). Un ticket n'a
 * pas d'org : la garde d'org des autres domaines n'a pas d'objet ici, l'identité du demandeur en tient lieu.
 *
 * Jamais lisible ni écrivable par l'agent : canal interne, notes internes, étiquettes, fiche du demandeur, clés et file
 * de l'équipe (côté modérateur : EX-7). Modifier ou supprimer un message déjà envoyé au support, y réagir : EX-17.
 * Aucun titre n'est rendu par le serveur (chiffré) ; le nom du modérateur qui prend en charge est du texte de tiers.
 */

const id = z.string().min(1).max(64);
const ticketRef = z.object({ ticketId: id });
const listParams = z.object({ status: z.enum(['open', 'closed']).optional() });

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

/** Vue d'un de MES tickets : métadonnées seulement (titre et messages sont chiffrés, lus par l'appareil). */
function ticketView(t: Awaited<ReturnType<typeof listOwnTickets>>[number]) {
    return {
        id: t.id,
        number: t.number,
        status: t.status,
        priority: t.priority,
        assignee: t.assignee ? { name: t.assignee.name } : null,
        organizationId: t.organization?.id ?? null,
        createdAt: t.createdAt,
        lastMessageAt: t.lastMessageAt,
        closedAt: t.closedAt,
    };
}

/** Résultat d'une fermeture ou d'une réouverture : l'état du ticket, sans clé ni titre chiffré. */
function stateView(data: unknown) {
    const t = data as { id?: string; number?: number; status?: string; closedAt?: string | null } | null;
    return t && t.id ? { id: t.id, number: t.number, status: t.status, closedAt: t.closedAt ?? null } : { success: true };
}

export const supportTools: ToolSpec[] = [
    {
        name: 'list_support_tickets',
        thirdPartyText: true,
        untrusted: 'support_ticket',
        domain: 'support',
        risk: 'R0',
        defaultPolicy: 'auto',
        keywords: ['support', 'ticket', 'demande', 'assistance', 'aide', 'sav', 'help', 'requests'],
        core: false,
        runtime: 'yes',
        description: `Lister mes demandes au support de Synco (${MAX_LISTED_TICKETS} au plus, les plus récemment actives d'abord) : numéro, état, personne qui la traite. Le titre et les échanges sont chiffrés : utiliser read_support_ticket.`,
        parameters: listParams,
        category: 'server',
        mutating: false,
        execute: run(listParams, async ({ userId }, a) => {
            const tickets = await listOwnTickets(userId, { status: a.status, take: MAX_LISTED_TICKETS + 1 });
            return ok({ tickets: tickets.slice(0, MAX_LISTED_TICKETS).map(ticketView), truncated: tickets.length > MAX_LISTED_TICKETS });
        }),
    },
    {
        name: 'read_support_ticket',
        thirdPartyText: true,
        untrusted: 'support_ticket',
        domain: 'support',
        risk: 'R0',
        defaultPolicy: 'auto',
        keywords: ['support', 'ticket', 'lire', 'échanges', 'réponse', 'demande', 'read'],
        core: false,
        // La clé du ticket (`support:<id>`) n'est jamais déléguée au runtime (03 §2) : lecture sur l'appareil seulement.
        runtime: 'device_only',
        description: "Lire une de mes demandes au support et ses échanges publics (déchiffrés sur l'appareil seulement). Les réponses de l'équipe sont du texte de tiers.",
        parameters: z.object({ ticketId: id, before: id.optional() }),
        category: 'client',
        mutating: false,
    },
    {
        name: 'create_support_ticket',
        thirdPartyText: false,
        domain: 'support',
        risk: 'R4',
        defaultPolicy: 'ask',
        keywords: ['support', 'ticket', 'ouvrir', 'écrire', 'contacter', 'aide', 'bug', 'problème', 'contact', 'open'],
        core: false,
        runtime: 'device_only',
        description: "Ouvrir une demande auprès de l'équipe de Synco (hors de l'organisation : elle lira le sujet et le texte). Exécuté par l'appareil, qui crée la clé du ticket.",
        parameters: z.object({ subject: z.string().min(1).max(200), text: z.string().min(1).max(8000) }),
        category: 'client',
        mutating: true,
    },
    {
        name: 'reply_support_ticket',
        thirdPartyText: false,
        domain: 'support',
        risk: 'R4',
        defaultPolicy: 'ask',
        keywords: ['support', 'ticket', 'répondre', 'écrire', 'message', 'reply'],
        core: false,
        runtime: 'device_only',
        description: "Répondre à l'équipe de Synco dans une de mes demandes (hors de l'organisation). Un message envoyé ne peut ni être modifié ni supprimé par l'agent.",
        parameters: z.object({ ticketId: id, text: z.string().min(1).max(8000) }),
        category: 'client',
        mutating: true,
    },
    {
        name: 'close_support_ticket',
        thirdPartyText: false,
        domain: 'support',
        risk: 'R2',
        defaultPolicy: 'ask',
        keywords: ['support', 'ticket', 'fermer', 'clore', 'résolu', 'close'],
        core: false,
        runtime: 'yes',
        description: 'Fermer ma demande au support (je peux la rouvrir ensuite).',
        parameters: ticketRef,
        category: 'server',
        mutating: true,
        execute: run(ticketRef, async ({ userId }, a) => {
            const r = await closeOwnTicket(userId, a.ticketId);
            return r.ok ? ok(stateView(r.data)) : r;
        }),
    },
    {
        name: 'reopen_support_ticket',
        thirdPartyText: false,
        domain: 'support',
        risk: 'R2',
        defaultPolicy: 'ask',
        keywords: ['support', 'ticket', 'rouvrir', 'reopen'],
        core: false,
        runtime: 'yes',
        description: 'Rouvrir ma demande au support, résolue ou fermée.',
        parameters: ticketRef,
        category: 'server',
        mutating: true,
        execute: run(ticketRef, async ({ userId }, a) => {
            const r = await reopenOwnTicket(userId, a.ticketId);
            return r.ok ? ok(stateView(r.data)) : r;
        }),
    },
];
