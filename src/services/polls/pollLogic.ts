import { z } from 'zod';

/**
 * Sondages (synco_app/vibe/features/POLLS_FEATURE.md) : règles pures, sans base ni socket.
 *
 * Le serveur ne lit aucun texte : question (contenu du message) et libellés des options sont chiffrés côté client.
 * Il tient la structure (réglages, ordre des options) et les votes, qu'il compte.
 */

export const POLL_LIMITS = {
    minOptions: 2,
    /** Options posées à la création. */
    maxOptions: 20,
    /** Plafond une fois les « Autre » ajoutés. */
    maxTotalOptions: 50,
    /** Libellé chiffré en base64 (~1,5 Ko de texte clair). */
    maxLabelLength: 4096,
    maxIvLength: 64,
    /** Une fin plus lointaine qu'un an est refusée. */
    maxDurationMs: 366 * 24 * 60 * 60 * 1000,
    /** Avatars renvoyés par option (pile de la carte) ; la liste entière passe par `poll:voters`. */
    voterPreview: 3,
} as const;

export type PollKind = 'thread' | 'dm';

export const pollKindSchema = z.enum(['thread', 'dm']);

export const pollOptionInputSchema = z.object({
    label: z.string().min(1).max(POLL_LIMITS.maxLabelLength),
    iv: z.string().min(1).max(POLL_LIMITS.maxIvLength),
}).strict();

const pollCreateSchema = z.object({
    options: z.array(pollOptionInputSchema).min(POLL_LIMITS.minOptions).max(POLL_LIMITS.maxOptions),
    anonymous: z.boolean().optional(),
    multipleChoice: z.boolean().optional(),
    allowOther: z.boolean().optional(),
    endsAt: z.string().datetime({ offset: true }).nullish(),
}).strict();

export interface PollCreateInput {
    options: Array<{ label: string; iv: string }>;
    anonymous: boolean;
    multipleChoice: boolean;
    allowOther: boolean;
    endsAt: Date | null;
}

export type Parsed<T> = { ok: true; data: T } | { ok: false; error: string };

/** Réglages et options d'un sondage envoyé avec son message. */
export function parsePollCreate(raw: unknown, now: Date = new Date()): Parsed<PollCreateInput> {
    const parsed = pollCreateSchema.safeParse(raw);
    if (!parsed.success) return { ok: false, error: 'Sondage invalide.' };
    const { options, anonymous, multipleChoice, allowOther, endsAt } = parsed.data;
    let end: Date | null = null;
    if (endsAt) {
        end = new Date(endsAt);
        if (end.getTime() <= now.getTime()) return { ok: false, error: 'La fin du sondage doit être dans le futur.' };
        if (end.getTime() - now.getTime() > POLL_LIMITS.maxDurationMs) return { ok: false, error: 'La fin du sondage doit être dans moins d\'un an.' };
    }
    return {
        ok: true,
        data: {
            options,
            anonymous: anonymous ?? false,
            multipleChoice: multipleChoice ?? false,
            allowOther: allowOther ?? false,
            endsAt: end,
        },
    };
}

/** `data.poll.create` d'un message : options dans l'ordre reçu, toutes sous la version de clé du message. */
export function pollCreateData(input: PollCreateInput, creatorId: string, keyVersion: number | null) {
    return {
        creatorId,
        anonymous: input.anonymous,
        multipleChoice: input.multipleChoice,
        allowOther: input.allowOther,
        endsAt: input.endsAt,
        options: {
            create: input.options.map((o, position) => ({
                label: o.label,
                iv: o.iv,
                keyVersion,
                authorId: creatorId,
                position,
            })),
        },
    };
}

export interface PollTiming { closedAt: Date | null; endsAt: Date | null }

export const isPollOpen = (poll: PollTiming, now: Date = new Date()): boolean =>
    !poll.closedAt && (!poll.endsAt || poll.endsAt.getTime() > now.getTime());

/**
 * Choix complet d'un votant (il remplace le précédent ; vide = retrait du vote). Doublons retirés ; chaque id doit
 * être une option du sondage ; un seul choix hors vote multiple.
 */
export function normalizeVoteSelection(raw: unknown, multipleChoice: boolean, validIds: ReadonlySet<string>): Parsed<string[]> {
    if (!Array.isArray(raw) || raw.length > POLL_LIMITS.maxTotalOptions) return { ok: false, error: 'Vote invalide.' };
    const ids = [...new Set(raw)];
    if (!ids.every((id): id is string => typeof id === 'string' && validIds.has(id))) return { ok: false, error: 'Option inconnue.' };
    if (!multipleChoice && ids.length > 1) return { ok: false, error: 'Ce sondage n\'accepte qu\'un seul choix.' };
    return { ok: true, data: ids };
}

export interface PollRow extends PollTiming {
    id: string;
    messageId: string | null;
    dmMessageId: string | null;
    creatorId: string;
    anonymous: boolean;
    multipleChoice: boolean;
    allowOther: boolean;
    createdAt: Date;
}

export interface PollOptionRow {
    id: string;
    label: string;
    iv: string;
    keyVersion: number | null;
    isOther: boolean;
    position: number;
}

export interface PollVoteRow { optionId: string; userId: string; createdAt: Date }

export interface PollOptionState {
    id: string;
    label: string;
    iv: string;
    keyVersion: number | null;
    isOther: boolean;
    count: number;
    /** Derniers votants (au plus POLL_LIMITS.voterPreview) ; absent si le sondage est anonyme. */
    voters?: string[];
}

/** État commun à tous les lecteurs (diffusé tel quel au salon). */
export interface PollPublicState {
    id: string;
    kind: PollKind;
    messageId: string;
    creatorId: string;
    anonymous: boolean;
    multipleChoice: boolean;
    allowOther: boolean;
    endsAt: string | null;
    closedAt: string | null;
    createdAt: string;
    /** Personnes distinctes ayant voté (≠ somme des votes en vote multiple). */
    totalVoters: number;
    options: PollOptionState[];
}

/** État vu par un lecteur : ses propres votes en plus. */
export interface PollViewerState extends PollPublicState { myVotes: string[] }

/**
 * État public d'un sondage. Anonyme : ni votants, ni auteurs des options « Autre » (l'auteur vote d'office pour
 * la sienne, son nom trahirait son vote) — seulement les décomptes.
 */
export function summarizePoll(poll: PollRow, options: PollOptionRow[], votes: PollVoteRow[]): PollPublicState {
    const byOption = new Map<string, PollVoteRow[]>();
    for (const v of votes) {
        const list = byOption.get(v.optionId);
        if (list) list.push(v); else byOption.set(v.optionId, [v]);
    }
    const kind: PollKind = poll.messageId ? 'thread' : 'dm';
    return {
        id: poll.id,
        kind,
        messageId: (poll.messageId ?? poll.dmMessageId)!,
        creatorId: poll.creatorId,
        anonymous: poll.anonymous,
        multipleChoice: poll.multipleChoice,
        allowOther: poll.allowOther,
        endsAt: poll.endsAt?.toISOString() ?? null,
        closedAt: poll.closedAt?.toISOString() ?? null,
        createdAt: poll.createdAt.toISOString(),
        totalVoters: new Set(votes.map(v => v.userId)).size,
        options: [...options].sort((a, b) => a.position - b.position).map(o => {
            const list = byOption.get(o.id) ?? [];
            const state: PollOptionState = { id: o.id, label: o.label, iv: o.iv, keyVersion: o.keyVersion, isOther: o.isOther, count: list.length };
            if (!poll.anonymous) {
                state.voters = [...list]
                    .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
                    .slice(0, POLL_LIMITS.voterPreview)
                    .map(v => v.userId);
            }
            return state;
        }),
    };
}

export const myVotesOf = (votes: PollVoteRow[], userId: string): string[] =>
    votes.filter(v => v.userId === userId).map(v => v.optionId);
