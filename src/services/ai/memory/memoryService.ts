import type { ServiceCtx } from '@/services/aiRuntime/conversationResult.js';
import type { AuthorizedConversation } from '@/services/aiRuntime/conversationLease.js';
import {
    MEMORY_MAX_ENTRIES,
    MEMORY_PAGE_SIZE,
    MEMORY_RETENTION_MS,
    memErr,
    memOk,
    type MemoryEntryBody,
    type MemoryErrorCode,
    type MemoryKeyBody,
    type MemoryResult,
} from './memoryContract.js';
import { verifyMemoryEnvelope } from './memoryEnvelope.js';
import { removeMemoryDelegationEntries } from './memoryLifecycle.js';

/**
 * Mémoire durable de l'agent (15 §4, 07 §12). Services de l'UTILISATEUR (propriétaire seulement : chaque requête croise
 * `userId` ET `orgId`) et lecture du worker parent. L'écriture d'un souvenir n'existe que dans ce fichier, appelée par
 * les routes utilisateur : le runtime n'a AUCUNE route d'écriture (PC134 : rien ne persiste sans l'appareil).
 *
 * Politique `agent_memory` (12 §11.1, défaut `none`, PC146) : refusée sur toute écriture et sur la lecture du worker.
 * La lecture par l'utilisateur et l'effacement restent possibles politique fermée (droits d'accès et d'effacement).
 *
 * `content` et `encryptedKey` sont des champs `@encrypted` du schéma : ils ne servent JAMAIS de filtre `where`.
 */

export interface MemoryKeyView {
    mkVersion: number;
    encryptedKey: string;
    commitment: string;
    signature: string;
}

export interface MemoryEntryView {
    id: string;
    mkVersion: number;
    content: string;
    length: number;
    createdAt: Date;
    updatedAt: Date;
    expiresAt: Date;
}

export interface MemoryPage {
    entries: MemoryEntryView[];
    next: string | null;
}

const ENTRY_SELECT = { id: true, mkVersion: true, content: true, length: true, createdAt: true, updatedAt: true, expiresAt: true } as const;

async function memoryAllowed(ctx: ServiceCtx, orgId: string, userId: string): Promise<boolean> {
    const decision = await ctx.deps.isFeatureAllowed(orgId, userId, 'agent_memory');
    return decision.allowed;
}

const latestKey = (ctx: ServiceCtx, userId: string, orgId: string) =>
    ctx.db.aiMemoryKey.findFirst({ where: { userId, orgId }, orderBy: { mkVersion: 'desc' } });

export async function getKey(ctx: ServiceCtx, userId: string, orgId: string): Promise<MemoryResult<MemoryKeyView>> {
    const key = await latestKey(ctx, userId, orgId);
    if (!key) return memErr('not_found');
    return memOk({ mkVersion: key.mkVersion, encryptedKey: key.encryptedKey, commitment: key.commitment, signature: key.signature });
}

/**
 * Dépôt de `MK` scellée. Refusé : politique fermée ; une clé existe déjà (`409 memory_key_exists`, « Tout effacer »
 * d'abord) ; signature qui ne couvre pas `aimem:<orgId>:<userId>` avec la clé de signature du compte (enveloppe copiée).
 */
export async function createKey(ctx: ServiceCtx, userId: string, orgId: string, body: MemoryKeyBody): Promise<MemoryResult<{ mkVersion: number }>> {
    if (!(await memoryAllowed(ctx, orgId, userId))) return memErr('feature_not_allowed');
    const user = await ctx.db.user.findUnique({ where: { id: userId }, select: { publicSignKey: true } });
    if (!user?.publicSignKey) return memErr('identity_missing');
    const valid = await verifyMemoryEnvelope({
        publicSignKey: user.publicSignKey, orgId, userId, mkVersion: body.mkVersion, commitment: body.commitment, signature: body.signature,
    });
    if (!valid) return memErr('invalid_envelope');
    try {
        return await ctx.db.$transaction(async (tx): Promise<MemoryResult<{ mkVersion: number }>> => {
            const current = await tx.aiMemoryKey.findFirst({ where: { userId, orgId }, select: { mkVersion: true }, orderBy: { mkVersion: 'desc' } });
            if (current) return memErr('memory_key_exists');
            // Compteur qui survit à « Tout effacer » : jamais une version déjà émise (rejeu d'une ancienne enveloppe).
            const counter = await tx.aiMemoryCounter.findFirst({ where: { userId, orgId }, select: { lastMkVersion: true } });
            const last = counter?.lastMkVersion ?? 0;
            if (body.mkVersion !== last + 1) return memErr('memory_key_stale');
            await tx.aiMemoryKey.create({
                data: { userId, orgId, mkVersion: body.mkVersion, encryptedKey: body.encryptedKey, commitment: body.commitment, signature: body.signature },
            });
            if (counter) {
                // Condition rejouée : deux dépôts concurrents ne passent pas tous les deux.
                const { count } = await tx.aiMemoryCounter.updateMany({ where: { userId, orgId, lastMkVersion: last }, data: { lastMkVersion: body.mkVersion } });
                if (count !== 1) throw new MemoryAbort('memory_key_stale');
            } else {
                await tx.aiMemoryCounter.create({ data: { userId, orgId, lastMkVersion: body.mkVersion } });
            }
            return memOk({ mkVersion: body.mkVersion });
        });
    } catch (error) {
        if (error instanceof MemoryAbort) return memErr(error.code);
        if (isUnique(error)) return memErr('memory_key_exists');
        throw error;
    }
}

/** Annule la transaction (Prisma ne revient en arrière que sur une exception). */
class MemoryAbort extends Error {
    constructor(readonly code: MemoryErrorCode) {
        super(code);
    }
}

function isUnique(error: unknown): boolean {
    return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'P2002';
}

/** Page de souvenirs d'un utilisateur dans une org : 100 au plus, curseur = dernier `id`. */
export async function listEntries(ctx: ServiceCtx, userId: string, orgId: string, cursor?: string, mkVersion?: number): Promise<MemoryPage> {
    const rows = await ctx.db.aiMemoryEntry.findMany({
        where: { userId, orgId, ...(mkVersion !== undefined ? { mkVersion } : {}), ...(cursor ? { id: { gt: cursor } } : {}) },
        orderBy: { id: 'asc' },
        take: MEMORY_PAGE_SIZE + 1,
        select: ENTRY_SELECT,
    });
    const page = rows.slice(0, MEMORY_PAGE_SIZE);
    return { entries: page, next: rows.length > MEMORY_PAGE_SIZE ? page[page.length - 1]!.id : null };
}

/**
 * Crée ou remplace un souvenir (PUT, action de l'appareil). La version doit être celle de la clé courante (sinon
 * `memory_key_stale`) ; un `id` qui appartient à une autre personne ou une autre org n'est jamais écrasé.
 */
export async function putEntry(
    ctx: ServiceCtx,
    userId: string,
    orgId: string,
    entryId: string,
    body: MemoryEntryBody,
): Promise<MemoryResult<{ created: boolean; expiresAt: Date }>> {
    if (!(await memoryAllowed(ctx, orgId, userId))) return memErr('feature_not_allowed');
    const expiresAt = new Date(ctx.now.getTime() + MEMORY_RETENTION_MS);
    // La clé et sa version sont relues DANS la transaction : un « Tout effacer » concurrent n'écrit pas sous une clé disparue.
    return ctx.db.$transaction(async (tx): Promise<MemoryResult<{ created: boolean; expiresAt: Date }>> => {
        const key = await tx.aiMemoryKey.findFirst({ where: { userId, orgId }, orderBy: { mkVersion: 'desc' }, select: { mkVersion: true } });
        if (!key || key.mkVersion !== body.mkVersion) return memErr('memory_key_stale');
        const existing = await tx.aiMemoryEntry.findUnique({ where: { id: entryId }, select: { userId: true, orgId: true } });
        if (existing) {
            // Identifiant d'une autre personne ou d'une autre org : même réponse qu'un corps invalide (n'en révèle pas l'existence).
            if (existing.userId !== userId || existing.orgId !== orgId) return memErr('invalid_body');
            const { count } = await tx.aiMemoryEntry.updateMany({
                where: { id: entryId, userId, orgId },
                data: { mkVersion: body.mkVersion, content: body.content, length: body.length, expiresAt },
            });
            return count === 1 ? memOk({ created: false, expiresAt }) : memErr('not_found');
        }
        if ((await tx.aiMemoryEntry.count({ where: { userId, orgId } })) >= MEMORY_MAX_ENTRIES) return memErr('memory_full');
        try {
            await tx.aiMemoryEntry.create({
                data: { id: entryId, userId, orgId, mkVersion: body.mkVersion, content: body.content, length: body.length, expiresAt },
            });
        } catch (error) {
            if (isUnique(error)) return memErr('invalid_body');
            throw error;
        }
        // Deux créations concurrentes à 99 souvenirs : la relecture annule la création qui dépasse (la borne tient toujours).
        if ((await tx.aiMemoryEntry.count({ where: { userId, orgId } })) > MEMORY_MAX_ENTRIES) {
            await tx.aiMemoryEntry.deleteMany({ where: { id: entryId, userId, orgId } });
            return memErr('memory_full');
        }
        return memOk({ created: true, expiresAt });
    });
}

/** « Garder » : repousse l'expiration d'un an. */
export async function keepEntry(ctx: ServiceCtx, userId: string, orgId: string, entryId: string): Promise<MemoryResult<{ expiresAt: Date }>> {
    if (!(await memoryAllowed(ctx, orgId, userId))) return memErr('feature_not_allowed');
    const expiresAt = new Date(ctx.now.getTime() + MEMORY_RETENTION_MS);
    const { count } = await ctx.db.aiMemoryEntry.updateMany({ where: { id: entryId, userId, orgId }, data: { expiresAt } });
    return count === 1 ? memOk({ expiresAt }) : memErr('not_found');
}

export async function deleteEntry(ctx: ServiceCtx, userId: string, orgId: string, entryId: string): Promise<void> {
    await ctx.db.aiMemoryEntry.deleteMany({ where: { id: entryId, userId, orgId } });
}

/**
 * « Tout effacer » : lignes ET clé (la suivante prend une nouvelle `mkVersion`), puis la clé sort des délégations de la
 * personne dans cette org : une copie de l'ancienne `MK` restée chez le runtime ne lit plus rien.
 */
export async function deleteAll(ctx: ServiceCtx, userId: string, orgId: string): Promise<void> {
    await ctx.db.$transaction(async (tx) => {
        await tx.aiMemoryEntry.deleteMany({ where: { userId, orgId } });
        await tx.aiMemoryKey.deleteMany({ where: { userId, orgId } });
    });
    await removeMemoryDelegationEntries(ctx, userId, orgId);
}

/**
 * Lecture du worker PARENT (04 §4.2, 07 §12) : souvenirs du PROPRIÉTAIRE de la conversation dans son org (jamais d'un
 * paramètre de la requête). Refusée politique fermée, et sans entrée `memory` à la version courante dans la délégation
 * de l'autorisation (la personne n'a pas confié `MK` à ce runtime).
 */
export async function listEntriesForRuntime(ctx: ServiceCtx, conv: AuthorizedConversation, cursor?: string): Promise<MemoryResult<MemoryPage>> {
    const { userId, orgId } = conv.session;
    if (!(await memoryAllowed(ctx, orgId, userId))) return memErr('feature_not_allowed');
    const key = await latestKey(ctx, userId, orgId);
    if (!key) return memErr('not_found');
    const delegated = await ctx.db.aiRuntimeDelegationEntry.findFirst({
        where: { delegationId: conv.delegationId, kind: 'memory', ref: userId, version: key.mkVersion },
        select: { id: true },
    });
    if (!delegated) return memErr('key_not_delegated');
    // Seulement les souvenirs de la clé courante : ceux d'une version périmée (course avec « Tout effacer ») ne sont jamais servis.
    return memOk(await listEntries(ctx, userId, orgId, cursor, key.mkVersion));
}
