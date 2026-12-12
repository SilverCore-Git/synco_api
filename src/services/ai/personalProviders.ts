import type { Db } from '@/services/aiRuntime/conversationDeps.js';
import {
    PERSONAL_PROVIDER_LIMIT,
    PERSONAL_PROVIDER_WARNING_VERSION,
} from '@/services/aiRuntime/featurePolicyContract.js';
import { isFeatureAllowed, readOrgAiConfig, type PolicyReadDb } from '@/services/aiRuntime/featurePolicy.js';
import {
    allowedModelIds,
    allowedPersonalKinds,
    cleanEntry,
    isPersonalProviderKind,
    normalizeAiConfig,
    tierModels,
    type AiProviderEntry,
    type NormalizedAiConfig,
    type PersonalProviderKind,
} from './orgAiConfig.js';

/**
 * Fournisseurs IA personnels d'un membre (synco_ai_runtime/docs/plan/15 §12, 07 §13, PC138, PC143 à PC145).
 *
 * Invariants :
 *  - `apiKey` n'est JAMAIS renvoyée par une liste ou une vue d'admin ; seul `secret()` la rend, au propriétaire, pour
 *    `custom`, jamais pour une ligne bloquée ou retirée ;
 *  - blocage et retrait d'autorisation effacent `apiKey` dans la MÊME transaction (PC145) ;
 *  - le contrôle serveur à chaque usage = politique `personal_ai_providers` ET type permis ET ligne non bloquée,
 *    non retirée, du demandeur, dans l'org courante (`resolveUsable`) ;
 *  - l'API n'appelle jamais une adresse choisie par le membre (pas de SSRF) : `custom` et `gateway` sont appelés par le
 *    navigateur, les types cloud par l'URL fixe du fournisseur.
 */

export type PersonalState = 'active' | 'blocked' | 'withdrawn';

export type PersonalErrorCode =
    | 'invalid_body'
    | 'not_found'
    | 'forbidden'
    | 'feature_not_allowed'
    | 'personal_provider_kind'
    | 'personal_provider_limit'
    | 'personal_provider_blocked'
    | 'personal_provider_client_only'
    | 'warning_outdated';

const STATUS: Record<PersonalErrorCode, number> = {
    invalid_body: 400,
    not_found: 404,
    forbidden: 403,
    feature_not_allowed: 403,
    personal_provider_kind: 403,
    personal_provider_limit: 409,
    personal_provider_blocked: 403,
    personal_provider_client_only: 400,
    warning_outdated: 400,
};

export class PersonalProviderError extends Error {
    constructor(readonly code: PersonalErrorCode) {
        super(code);
    }
    get status(): number {
        return STATUS[this.code];
    }
}

export type PersonalDb = Pick<Db, 'aiPersonalProvider' | 'aiFeaturePolicyEvent'> & PolicyReadDb;
type RowDb = Pick<Db, 'aiPersonalProvider'>;

const MAX_LABEL = 60;
const MAX_KEY = 4096;
const CLOUD_KINDS: readonly PersonalProviderKind[] = ['openai', 'mistral', 'gemini', 'anthropic'];
export const isCloudKind = (kind: string): boolean => (CLOUD_KINDS as readonly string[]).includes(kind);

/**
 * Contenu de `config` (JSON chiffré en base), format courant :
 * `{ v: 1, modelId, models?, lightModelId?, strongModelId?, endpointUrl?, gatewayUrl? }`. `models` (modèles proposés dans
 * la conversation) contient toujours `modelId` et les paliers ; absent dans l'ancien format.
 */
export interface PersonalConfig {
    v: 1;
    modelId: string;
    models?: string[];
    lightModelId?: string;
    strongModelId?: string;
    endpointUrl?: string;
    gatewayUrl?: string;
}

/** Lecture tolérante (`v` absent = 1, champs inconnus ignorés) ; illisible → null. Même normalisation que les entrées de l'org. */
export function parsePersonalConfig(json: string | null | undefined): PersonalConfig | null {
    if (!json) return null;
    let raw: unknown;
    try { raw = JSON.parse(json); } catch { return null; }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const entry = cleanEntry({ ...(raw as Record<string, unknown>), enabled: true });
    if (!entry.modelId) return null;
    return {
        v: 1,
        modelId: entry.modelId,
        ...(entry.models && { models: entry.models }),
        ...(entry.lightModelId && { lightModelId: entry.lightModelId }),
        ...(entry.strongModelId && { strongModelId: entry.strongModelId }),
        ...(entry.endpointUrl && { endpointUrl: entry.endpointUrl }),
        ...(entry.gatewayUrl && { gatewayUrl: entry.gatewayUrl }),
    };
}

/** Valide une `config` entrante selon le type : seuls les champs utiles au type sont gardés. null = refus. */
export function normalizeIncomingConfig(kind: PersonalProviderKind, raw: unknown): PersonalConfig | null {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const entry = cleanEntry({ ...(raw as Record<string, unknown>), enabled: true });
    if (!entry.modelId) return null;
    const config: PersonalConfig = { v: 1, modelId: entry.modelId };
    if (entry.models) config.models = entry.models;
    if (entry.lightModelId) config.lightModelId = entry.lightModelId;
    if (entry.strongModelId) config.strongModelId = entry.strongModelId;
    if (kind === 'custom') {
        let url: URL;
        try { url = new URL(entry.endpointUrl ?? ''); } catch { return null; }
        if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.username || url.password) return null;
        config.endpointUrl = entry.endpointUrl;
    }
    // `gatewayUrl` : cleanEntry l'a déjà passée à canonicalGatewayUrl (HTTPS, origine autorisée) ; absente = refus.
    if (kind === 'gateway') {
        if (!entry.gatewayUrl) return null;
        config.gatewayUrl = entry.gatewayUrl;
    }
    return config;
}

const cleanLabel = (v: unknown): string | null =>
    typeof v === 'string' && v.trim().length > 0 && v.trim().length <= MAX_LABEL ? v.trim() : null;

interface Row {
    id: string;
    orgId: string;
    userId: string;
    kind: string;
    label: string;
    config: string;
    apiKey: string | null;
    warningVersion: number;
    blockedAt: Date | null;
    blockedBy: string | null;
    withdrawnAt: Date | null;
    createdAt: Date;
}

export const stateOf = (row: Pick<Row, 'blockedAt' | 'withdrawnAt'>): PersonalState =>
    row.blockedAt ? 'blocked' : row.withdrawnAt ? 'withdrawn' : 'active';

/** Vue du membre : jamais la clé (`hasApiKey` seulement). Bloqué ou retiré : aucune configuration (information seule). */
export interface MemberView {
    id: string;
    kind: string;
    label: string;
    config: PersonalConfig | null;
    hasApiKey: boolean;
    state: PersonalState;
    warningVersion: number;
    createdAt: Date;
}

export const memberView = (row: Row): MemberView => ({
    id: row.id,
    kind: row.kind,
    label: row.label,
    config: parsePersonalConfig(row.config),
    hasApiKey: !!row.apiKey,
    state: stateOf(row),
    warningVersion: row.warningVersion,
    createdAt: row.createdAt,
});

const SELECT = {
    id: true, orgId: true, userId: true, kind: true, label: true, config: true, apiKey: true, warningVersion: true,
    blockedAt: true, blockedBy: true, withdrawnAt: true, createdAt: true,
} as const;

export async function listMine(db: RowDb, orgId: string, userId: string): Promise<MemberView[]> {
    const rows = await db.aiPersonalProvider.findMany({
        where: { orgId, userId, hiddenAt: null }, orderBy: { createdAt: 'asc' }, take: PERSONAL_PROVIDER_LIMIT, select: SELECT,
    });
    return rows.map(memberView);
}

/** Types permis par l'admin pour cette org. */
async function allowedKindsOf(db: PersonalDb, orgId: string): Promise<readonly PersonalProviderKind[]> {
    return allowedPersonalKinds(normalizeAiConfig(await readOrgAiConfig(db, orgId)));
}

async function requireAllowed(db: PersonalDb, orgId: string, userId: string, now: Date): Promise<void> {
    const decision = await isFeatureAllowed(db, orgId, userId, 'personal_ai_providers', now);
    if (!decision.allowed) throw new PersonalProviderError('feature_not_allowed');
}

export interface CreateInput {
    kind: unknown;
    label: unknown;
    config: unknown;
    apiKey?: unknown;
    warningVersion: unknown;
}

export async function create(db: PersonalDb & Pick<Db, '$transaction'>, orgId: string, userId: string, input: CreateInput, now: Date): Promise<MemberView> {
    if (!isPersonalProviderKind(input.kind)) throw new PersonalProviderError('invalid_body');
    const kind = input.kind;
    const label = cleanLabel(input.label);
    const config = normalizeIncomingConfig(kind, input.config);
    const apiKey = input.apiKey === undefined || input.apiKey === null || input.apiKey === ''
        ? null
        : typeof input.apiKey === 'string' && input.apiKey.length <= MAX_KEY ? input.apiKey : undefined;
    if (!label || !config || apiKey === undefined || typeof input.warningVersion !== 'number' || !Number.isInteger(input.warningVersion)) {
        throw new PersonalProviderError('invalid_body');
    }
    // Un type cloud exige une clé (l'API appelle le fournisseur avec) ; `custom`/`gateway` : facultative.
    if (isCloudKind(kind) && !apiKey) throw new PersonalProviderError('invalid_body');
    if (input.warningVersion !== PERSONAL_PROVIDER_WARNING_VERSION) throw new PersonalProviderError('warning_outdated');
    await requireAllowed(db, orgId, userId, now);
    if (!(await allowedKindsOf(db, orgId)).includes(kind)) throw new PersonalProviderError('personal_provider_kind');

    return db.$transaction(async (tx) => {
        // Verrou de la ligne de politique (comme les écritures de `featurePolicyService`) : un retrait d'autorisation
        // concurrent attend la fin de cette création, puis efface la ligne créée ; un retrait déjà validé est vu ici.
        await tx.aiFeaturePolicy.updateMany({ where: { orgId, feature: 'personal_ai_providers' }, data: { updatedAt: now } });
        await requireAllowed(tx, orgId, userId, now);
        if (!(await allowedKindsOf(tx, orgId)).includes(kind)) throw new PersonalProviderError('personal_provider_kind');
        // Un blocage survit à la suppression par le membre : tant qu'une ligne bloquée de ce type existe, pas de nouvelle
        // ligne (la configuration est chiffrée : le contrôle porte sur le type). Seul l'administrateur débloque.
        const blocked = await tx.aiPersonalProvider.count({ where: { orgId, userId, kind, blockedAt: { not: null } } });
        if (blocked > 0) throw new PersonalProviderError('personal_provider_blocked');
        const count = await tx.aiPersonalProvider.count({ where: { orgId, userId, hiddenAt: null } });
        if (count >= PERSONAL_PROVIDER_LIMIT) throw new PersonalProviderError('personal_provider_limit');
        const row = await tx.aiPersonalProvider.create({
            data: { orgId, userId, kind, label, config: JSON.stringify(config), apiKey, warningVersion: PERSONAL_PROVIDER_WARNING_VERSION },
            select: SELECT,
        });
        return memberView(row);
    });
}

export interface UpdateInput {
    label?: unknown;
    config?: unknown;
    apiKey?: unknown;
    warningVersion?: unknown;
}

/** `PATCH` : propriétaire, ligne ni bloquée ni retirée. `apiKey: null` retire la clé ; absent = inchangée. */
export async function update(db: PersonalDb, orgId: string, userId: string, id: string, input: UpdateInput, now: Date): Promise<MemberView> {
    const row = await db.aiPersonalProvider.findFirst({ where: { id, orgId, userId }, select: SELECT });
    if (!row) throw new PersonalProviderError('not_found');
    if (row.blockedAt) throw new PersonalProviderError('personal_provider_blocked');
    if (row.withdrawnAt) throw new PersonalProviderError('feature_not_allowed');
    await requireAllowed(db, orgId, userId, now);
    if (!isPersonalProviderKind(row.kind)) throw new PersonalProviderError('invalid_body');
    const kind = row.kind;

    const data: { label?: string; config?: string; apiKey?: string | null; warningVersion?: number } = {};
    if (input.label !== undefined) {
        const label = cleanLabel(input.label);
        if (!label) throw new PersonalProviderError('invalid_body');
        data.label = label;
    }
    if (input.config !== undefined) {
        const config = normalizeIncomingConfig(kind, input.config);
        if (!config) throw new PersonalProviderError('invalid_body');
        data.config = JSON.stringify(config);
    }
    if (input.apiKey === null) {
        if (isCloudKind(kind)) throw new PersonalProviderError('invalid_body'); // une clé de type cloud ne se retire pas : on supprime la ligne
        data.apiKey = null;
    } else if (input.apiKey !== undefined) {
        if (typeof input.apiKey !== 'string' || input.apiKey.length === 0 || input.apiKey.length > MAX_KEY) throw new PersonalProviderError('invalid_body');
        data.apiKey = input.apiKey;
    }
    if (input.warningVersion !== undefined) {
        if (input.warningVersion !== PERSONAL_PROVIDER_WARNING_VERSION) throw new PersonalProviderError('warning_outdated');
        data.warningVersion = PERSONAL_PROVIDER_WARNING_VERSION;
    }
    // Redemande d'acceptation : une ligne d'une ancienne version d'avertissement ne sert plus (resolveUsable) ; PATCH la réarme.
    // `updateMany` conditionné à l'état : un blocage concurrent n'est pas écrasé.
    const r = await db.aiPersonalProvider.updateMany({ where: { id, orgId, userId, blockedAt: null, withdrawnAt: null }, data });
    if (r.count === 0) throw new PersonalProviderError('personal_provider_blocked');
    const fresh = await db.aiPersonalProvider.findFirst({ where: { id, orgId, userId }, select: SELECT });
    if (!fresh) throw new PersonalProviderError('not_found');
    return memberView(fresh);
}

/**
 * Suppression par le membre. Une ligne BLOQUÉE n'est jamais supprimée (sinon « supprimer puis ré-ajouter » contournerait
 * le blocage) : elle est seulement masquée au membre, sans clé ; seul l'administrateur la débloque (alors elle disparaît).
 */
export async function remove(db: RowDb, orgId: string, userId: string, id: string, now: Date = new Date()): Promise<void> {
    const hidden = await db.aiPersonalProvider.updateMany({ where: { id, orgId, userId, blockedAt: { not: null }, hiddenAt: null }, data: { hiddenAt: now, apiKey: null } });
    if (hidden.count > 0) return;
    const r = await db.aiPersonalProvider.deleteMany({ where: { id, orgId, userId, blockedAt: null } });
    if (r.count === 0) {
        // Déjà masquée (bloquée) : idempotent ; sinon inconnue.
        const kept = await db.aiPersonalProvider.count({ where: { id, orgId, userId, blockedAt: { not: null } } });
        if (kept === 0) throw new PersonalProviderError('not_found');
    }
}

/**
 * Clé d'un fournisseur `custom` pour le navigateur du propriétaire (15 §12.5) : refus si bloqué, retiré, politique
 * fermée ou type non permis. L'appelant pose `Cache-Control: no-store`.
 */
export async function secret(db: PersonalDb, orgId: string, userId: string, id: string, now: Date): Promise<{ apiKey: string | null }> {
    const row = await db.aiPersonalProvider.findFirst({ where: { id, orgId, userId }, select: SELECT });
    if (!row || row.kind !== 'custom') throw new PersonalProviderError('not_found');
    if (row.blockedAt || row.withdrawnAt) throw new PersonalProviderError('personal_provider_blocked');
    await requireAllowed(db, orgId, userId, now);
    if (!(await allowedKindsOf(db, orgId)).includes('custom')) throw new PersonalProviderError('personal_provider_kind');
    return { apiKey: row.apiKey };
}

/**
 * Clé d'un fournisseur cloud du membre, pour lister ses modèles côté serveur : jamais rendue au client. Propriétaire
 * seulement ; refus si bloqué, retiré, politique fermée ou type non permis.
 */
export async function storedCloudKey(db: PersonalDb, orgId: string, userId: string, id: string, now: Date): Promise<{ kind: string; apiKey: string | null }> {
    const row = await db.aiPersonalProvider.findFirst({ where: { id, orgId, userId }, select: SELECT });
    if (!row || !isCloudKind(row.kind)) throw new PersonalProviderError('not_found');
    if (row.blockedAt || row.withdrawnAt) throw new PersonalProviderError('personal_provider_blocked');
    await requireAllowed(db, orgId, userId, now);
    if (!isPersonalProviderKind(row.kind) || !(await allowedKindsOf(db, orgId)).includes(row.kind)) throw new PersonalProviderError('personal_provider_kind');
    return { kind: row.kind, apiKey: row.apiKey };
}

// ---------------------------------------------------------------------------
// Usage (régime server)
// ---------------------------------------------------------------------------

/** Préfixe du choix d'un fournisseur personnel dans `provider` (`personal:<id>`). */
export const PERSONAL_PREFIX = 'personal:';
export const personalIdOf = (provider: unknown): string | null =>
    typeof provider === 'string' && provider.startsWith(PERSONAL_PREFIX) && provider.length > PERSONAL_PREFIX.length && provider.length <= 200
        ? provider.slice(PERSONAL_PREFIX.length)
        : null;

export interface UsablePersonalProvider {
    id: string;
    kind: PersonalProviderKind;
    config: PersonalConfig;
    apiKey: string;
}

/**
 * Résolution à chaque usage (15 §12.2) : politique, type permis, ligne du demandeur dans l'org courante, ni bloquée ni
 * retirée, avertissement à la version courante. Un type `custom`/`gateway` n'est jamais servi par l'API
 * (`personal_provider_client_only`) : le navigateur appelle lui-même.
 */
export async function resolveUsable(db: PersonalDb, orgId: string, userId: string, id: string, now: Date): Promise<UsablePersonalProvider> {
    const row = await db.aiPersonalProvider.findFirst({ where: { id, orgId, userId }, select: SELECT });
    if (!row) throw new PersonalProviderError('not_found');
    if (row.blockedAt) throw new PersonalProviderError('personal_provider_blocked');
    if (row.withdrawnAt) throw new PersonalProviderError('feature_not_allowed');
    await requireAllowed(db, orgId, userId, now);
    if (!isPersonalProviderKind(row.kind)) throw new PersonalProviderError('not_found');
    if (!(await allowedKindsOf(db, orgId)).includes(row.kind)) throw new PersonalProviderError('personal_provider_kind');
    if (!isCloudKind(row.kind)) throw new PersonalProviderError('personal_provider_client_only');
    if (row.warningVersion < PERSONAL_PROVIDER_WARNING_VERSION) throw new PersonalProviderError('warning_outdated');
    const config = parsePersonalConfig(row.config);
    if (!config || !row.apiKey) throw new PersonalProviderError('invalid_body');
    return { id: row.id, kind: row.kind, config, apiKey: row.apiKey };
}

/**
 * Passerelle personnelle (15 §12.5, régime `client`) : URL canonique à lier au ticket sgt1 (`gw`). Mêmes contrôles qu'à
 * l'usage d'un type cloud (politique, type permis, ligne du demandeur ni bloquée ni retirée, avertissement à jour) ;
 * l'API n'appelle jamais cette adresse, elle ne fait que signer le ticket que le navigateur y présente.
 */
export async function resolvePersonalGatewayUrl(db: PersonalDb, orgId: string, userId: string, id: string, now: Date): Promise<string> {
    const row = await db.aiPersonalProvider.findFirst({ where: { id, orgId, userId }, select: SELECT });
    if (!row || row.kind !== 'gateway') throw new PersonalProviderError('not_found');
    if (row.blockedAt) throw new PersonalProviderError('personal_provider_blocked');
    if (row.withdrawnAt) throw new PersonalProviderError('feature_not_allowed');
    await requireAllowed(db, orgId, userId, now);
    if (!(await allowedKindsOf(db, orgId)).includes('gateway')) throw new PersonalProviderError('personal_provider_kind');
    if (row.warningVersion < PERSONAL_PROVIDER_WARNING_VERSION) throw new PersonalProviderError('warning_outdated');
    const gatewayUrl = parsePersonalConfig(row.config)?.gatewayUrl;
    if (!gatewayUrl) throw new PersonalProviderError('invalid_body');
    return gatewayUrl;
}

/** Entrée de config au format des fournisseurs de l'org (paliers inclus) : mêmes règles de modèle autorisé. */
export const personalEntry = (config: PersonalConfig): AiProviderEntry => ({ enabled: true, modelId: config.modelId, models: config.models, lightModelId: config.lightModelId, strongModelId: config.strongModelId });

export const personalTierModels = (config: PersonalConfig) => tierModels(personalEntry(config));
export const personalAllowedModels = (config: PersonalConfig): string[] => allowedModelIds(personalEntry(config));

// ---------------------------------------------------------------------------
// Administration
// ---------------------------------------------------------------------------

export const ADMIN_PAGE = 50;

export interface AdminView {
    id: string;
    userId: string;
    kind: string;
    label: string;
    host?: string;
    models: string[];
    createdAt: Date;
    state: PersonalState;
}

const hostOf = (config: PersonalConfig | null): string | undefined => {
    const raw = config?.endpointUrl ?? config?.gatewayUrl;
    if (!raw) return undefined;
    try { return new URL(raw).host; } catch { return undefined; }
};

/** Vue d'admin : jamais la clé, aucune date d'usage (PC50). */
export const adminView = (row: Row): AdminView => {
    const config = parsePersonalConfig(row.config);
    const host = hostOf(config);
    return {
        id: row.id,
        userId: row.userId,
        kind: row.kind,
        label: row.label,
        ...(host && { host }),
        models: config ? personalAllowedModels(config) : [],
        createdAt: row.createdAt,
        state: stateOf(row),
    };
};

/** 50 par page, curseur sur l'identifiant, filtres membre et type (jamais la liste complète d'une org de 1 000 membres). */
export async function adminList(
    db: RowDb,
    orgId: string,
    q: { cursor?: string; memberId?: string; id?: string; kind?: string },
): Promise<{ items: AdminView[]; next: string | null }> {
    const rows = await db.aiPersonalProvider.findMany({
        where: {
            orgId,
            ...(q.memberId && { userId: q.memberId }),
            ...(q.id && { id: q.id }),
            ...(q.kind && { kind: q.kind }),
            ...(q.cursor && { id: { gt: q.cursor } }),
        },
        orderBy: { id: 'asc' },
        take: ADMIN_PAGE + 1,
        select: SELECT,
    });
    const page = rows.slice(0, ADMIN_PAGE);
    return { items: page.map(adminView), next: rows.length > ADMIN_PAGE ? page[page.length - 1]!.id : null };
}

type BlockDb = Pick<Db, 'aiPersonalProvider' | 'aiFeaturePolicyEvent' | '$transaction'>;

/**
 * Blocage par un administrateur : effet immédiat, clé effacée DANS la même transaction (PC145), journal
 * `provider_blocked` (`userId` = le membre). Idempotent. Rend l'identifiant du membre (pour l'informer).
 */
export async function block(db: BlockDb, orgId: string, id: string, actorId: string, now: Date): Promise<string> {
    return db.$transaction(async (tx) => {
        const row = await tx.aiPersonalProvider.findFirst({ where: { id, orgId }, select: { userId: true, blockedAt: true } });
        if (!row) throw new PersonalProviderError('not_found');
        if (row.blockedAt) return row.userId;
        await tx.aiPersonalProvider.updateMany({ where: { id, orgId, blockedAt: null }, data: { blockedAt: now, blockedBy: actorId, apiKey: null } });
        await tx.aiFeaturePolicyEvent.create({
            data: { orgId, feature: 'personal_ai_providers', type: 'provider_blocked', actorId, userId: row.userId },
        });
        return row.userId;
    });
}

/** Déblocage : la ligne redevient utilisable APRÈS ressaisie de la clé par le membre (la clé a été effacée). */
export async function unblock(db: BlockDb, orgId: string, id: string, actorId: string): Promise<string> {
    return db.$transaction(async (tx) => {
        const row = await tx.aiPersonalProvider.findFirst({ where: { id, orgId }, select: { userId: true, blockedAt: true, hiddenAt: true } });
        if (!row) throw new PersonalProviderError('not_found');
        if (!row.blockedAt) return row.userId;
        // Ligne masquée par le membre : le déblocage lève l'interdiction du type, la ligne (sans clé) disparaît.
        if (row.hiddenAt) await tx.aiPersonalProvider.deleteMany({ where: { id, orgId, hiddenAt: { not: null } } });
        else await tx.aiPersonalProvider.updateMany({ where: { id, orgId, blockedAt: { not: null } }, data: { blockedAt: null, blockedBy: null } });
        await tx.aiFeaturePolicyEvent.create({
            data: { orgId, feature: 'personal_ai_providers', type: 'provider_unblocked', actorId, userId: row.userId },
        });
        return row.userId;
    });
}

// ---------------------------------------------------------------------------
// Retrait d'autorisation et effacement
// ---------------------------------------------------------------------------

/** Lots de 100 identifiants pour les requêtes `in`. */
const chunksOf = <T>(ids: readonly T[], size = 100): T[][] => {
    const out: T[][] = [];
    for (let i = 0; i < ids.length; i += size) out.push(ids.slice(i, i + size));
    return out;
};

/**
 * Retrait de l'autorisation `personal_ai_providers` (15 §12.6, PC145), DANS la transaction de l'écriture qui le provoque :
 * lignes marquées `withdrawnAt`, `apiKey` effacée tout de suite ; une ligne `revoked` au journal par personne touchée.
 * Rend le nombre de personnes touchées.
 */
export async function withdrawPersonalProviders(
    tx: Pick<Db, 'aiPersonalProvider' | 'aiFeaturePolicyEvent'>,
    now: Date,
    orgId: string,
    actorId: string,
    scope: { userIds?: readonly string[]; exceptUserIds?: readonly string[] },
): Promise<number> {
    const userFilter = scope.userIds
        ? { userId: { in: [...scope.userIds] } }
        : scope.exceptUserIds ? { userId: { notIn: [...scope.exceptUserIds] } } : {};
    const where = { orgId, withdrawnAt: null, ...userFilter };
    const rows = await tx.aiPersonalProvider.findMany({ where, select: { userId: true } });
    if (!rows.length) return 0;
    await tx.aiPersonalProvider.updateMany({ where, data: { withdrawnAt: now, apiKey: null } });
    const userIds = [...new Set(rows.map((r) => r.userId))];
    for (const ids of chunksOf(userIds, 500)) {
        await tx.aiFeaturePolicyEvent.createMany({
            data: ids.map((userId) => ({ orgId, feature: 'personal_ai_providers', type: 'revoked', actorId, userId })),
        });
    }
    return userIds.length;
}

/**
 * Un type retiré des types permis (`aiConfig.personalProviders.allowedKinds`) efface les clés des lignes de ce type
 * tout de suite, dans la transaction de l'écriture d'`aiConfig` (PC145) : lignes marquées `withdrawnAt` (le membre voit
 * « interdit par l'administrateur »). Les lignes déjà bloquées ou retirées sont laissées telles quelles.
 */
export async function withdrawDisallowedKinds(
    tx: Pick<Db, 'aiPersonalProvider'>,
    now: Date,
    orgId: string,
    cfg: NormalizedAiConfig,
): Promise<number> {
    const allowed = [...allowedPersonalKinds(cfg)];
    const r = await tx.aiPersonalProvider.updateMany({
        where: { orgId, kind: { notIn: allowed }, withdrawnAt: null, blockedAt: null },
        data: { withdrawnAt: now, apiKey: null },
    });
    return r.count;
}

/**
 * Effacement des fournisseurs personnels (et des accords « toujours autoriser », PC151) d'un membre : départ de l'org
 * (`orgId`) ou suppression du compte (sans `orgId`). Sans `@relation` : jamais atteint par une cascade (07 §10).
 */
export async function deletePersonalProvidersOf(
    tx: Pick<Db, 'aiPersonalProvider' | 'aiModelGrant'>,
    orgId: string | undefined,
    userId: string,
): Promise<void> {
    const where = orgId ? { orgId, userId } : { userId };
    await tx.aiPersonalProvider.deleteMany({ where });
    await tx.aiModelGrant.deleteMany({ where });
}
