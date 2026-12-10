import type { Db } from '@/services/aiRuntime/conversationDeps.js';
import { SUBJECT_COLUMNS } from './accountDeletionScope.js';
import { DATA_CATALOG } from './catalog.js';
import type { DataType, ModelName } from './catalogTypes.js';
import { DAY_MS, resolveRetention } from './purgeEngine.js';
import { delegateOf, fieldsOf, inChunks, scalarFieldsOf, type Row, type Where } from './modelAccess.js';

/**
 * Ce que le serveur détient sur UNE personne (R4, C2 §6 et §9) : décompte par type pour la page
 * « Mes données » et la fiche, collecte pour l'export. Tout part du catalogue et de
 * `accountDeletionScope.ts` (les colonnes qui portent l'identifiant), jamais d'une liste écrite à part.
 *
 * - Une ligne appartient à la personne si une de ses colonnes « propriétaire » la désigne (cascade,
 *   explicit, ou gardée à l'effacement mais à elle : `owned`, ex. ses messages dans une org ; scalaire). Les listes de membres (`membersId`) et les colonnes gardées pour d'autres
 *   (auteur d'un tiers) ne sont pas comptées.
 * - Données d'autrui : on ne compte et n'exporte que les lignes de la personne. Les messages
 *   reçus, les notifications qu'elle a envoyées et les affectations faites par d'autres en sont exclus
 *   (`OTHERS_COLUMNS`) [À VALIDER PAR UN JURISTE].
 */

const CATALOG: readonly DataType[] = DATA_CATALOG;

/** Colonnes qui désignent la personne mais portent le contenu ou la décision d'une autre. */
export const OTHERS_COLUMNS: ReadonlySet<string> = new Set([
    'DMMessage.recipientId',
    'Notification.senderId',
    'SupportTicket.assigneeId',
    'TodoList.assigneeId',
]);

/** Champs jamais exportés : secrets et jetons d'accès (la personne les a déjà, ou ne doit pas les voir en clair). */
export const SECRET_FIELD = /(token|secret|password|passphrase|apikey)/i;

/** Colonnes propriétaires de la personne dans `model` (scalaires, hors listes et hors colonnes d'autrui). */
/** Colonnes qui désignent la personne sans être « propriétaires » pour l'effacement (gardées comme preuve) mais qui font partie de son export. */
const EXTRA_OWNER_COLUMNS: Readonly<Partial<Record<ModelName, readonly string[]>>> = { PrivacyRequest: ['subjectUserId'] };

/** Colonnes de l'équipe, jamais exportées à la personne. */
const NEVER_EXPORTED: ReadonlySet<string> = new Set(['PrivacyRequest.handledById', 'PrivacyRequest.subjectAccessById']);

export function ownerColumns(model: ModelName): string[] {
    const extra = EXTRA_OWNER_COLUMNS[model];
    if (extra) return [...extra];
    const scope = SUBJECT_COLUMNS[model] ?? {};
    return Object.entries(scope)
        .filter(([, fate]) => fate.fate === 'cascade' || fate.fate === 'explicit' || (fate.fate === 'kept' && fate.owned === true))
        .map(([column]) => column)
        .filter((column) => fieldsOf(model).some((field) => field.name === column && field.kind === 'scalar' && !field.isList))
        .filter((column) => !OTHERS_COLUMNS.has(`${model}.${column}`));
}

/** Filtre « lignes de la personne » d'un modèle, ou `null` si le modèle n'a aucune colonne propriétaire. */
export function subjectWhere(model: ModelName, userId: string): Where | null {
    if (model === 'User') return { id: userId };
    const columns = ownerColumns(model);
    if (columns.length === 0) return null;
    return columns.length === 1 ? { [columns[0]!]: userId } : { OR: columns.map((column) => ({ [column]: userId })) };
}

export interface InventoryItem {
    dataTypeId: string;
    label: string;
    purpose: string;
    theme: string;
    protection: readonly string[];
    retention: string;
    /** Nombre de lignes de la personne ; `null` si le type n'est pas compté ligne à ligne (colonnes du compte, données hors serveur). */
    count: number | null;
    /** Prochaine suppression automatique (plus ancienne ligne + durée) ; absent pour la fiche admin (aucune date d'activité). */
    nextDeletionAt?: string | null;
    export: string;
    outside: boolean;
}

export async function buildInventory(db: Db, userId: string, options: { withNextDeletion: boolean }): Promise<InventoryItem[]> {
    return inChunks(CATALOG, 6, async (entry): Promise<InventoryItem> => {
        let count: number | null = null;
        let next: string | null = null;
        if (entry.theme !== 'outside') {
            if (entry.models.length === 0 && (entry.columns?.length ?? 0) > 0 && entry.columns?.some((column) => column.model === 'User')) {
                count = 1;
            } else {
                for (const model of entry.models) {
                    const where = subjectWhere(model, userId);
                    const delegate = delegateOf(db, model);
                    if (!where || !delegate) continue;
                    count = (count ?? 0) + (await delegate.count({ where }));
                }
            }
            if (options.withNextDeletion && count !== null && count > 0 && entry.retention.days !== undefined && entry.retention.anchor && entry.models.includes(entry.retention.anchor.model)) {
                const where = subjectWhere(entry.retention.anchor.model, userId);
                const delegate = delegateOf(db, entry.retention.anchor.model);
                if (where && delegate) {
                    const field = entry.retention.anchor.field;
                    const oldest = await delegate.findFirst({ where: { AND: [where, { [field]: { not: null } }] }, orderBy: { [field]: 'asc' }, select: { [field]: true } });
                    const date = oldest?.[field];
                    if (date instanceof Date) {
                        const plan = await resolveRetention(db, entry.id);
                        next = new Date(date.getTime() + plan.globalDays * DAY_MS).toISOString();
                    }
                }
            }
        }
        return {
            dataTypeId: entry.id,
            label: entry.label,
            purpose: entry.purpose,
            theme: entry.theme,
            protection: entry.protection,
            retention: entry.retention.summary,
            count,
            ...(options.withNextDeletion ? { nextDeletionAt: next } : {}),
            export: entry.export,
            outside: entry.theme === 'outside',
        };
    });
}

// ───────────────────────── Export ─────────────────────────

export const EXPORT_PAGE = 500;
/** Au plus ce nombre de lignes par modèle ; au-delà, `truncated` le dit. */
export const EXPORT_MAX_ROWS_PER_MODEL = 10_000;

export interface ExportedModel {
    rows: Row[];
    truncated: boolean;
}

export interface ExportedType {
    dataTypeId: string;
    label: string;
    protection: readonly string[];
    mode: string;
    models: Record<string, ExportedModel>;
}

/** Valeur sérialisable : dates en ISO, entiers longs et octets en texte. */
export function plain(value: unknown): unknown {
    if (value instanceof Date) return value.toISOString();
    if (typeof value === 'bigint') return value.toString();
    if (value instanceof Uint8Array) return Buffer.from(value).toString('base64');
    return value;
}

/** Colonnes exportées d'un modèle selon le mode du catalogue. `User` ne rend que ce qu'aucun autre type ne revendique. */
export function exportFields(entry: DataType, model: ModelName): string[] {
    const claimedElsewhere = new Set(
        CATALOG.filter((other) => other.id !== entry.id).flatMap((other) => (other.columns ?? []).filter((column) => column.model === model).flatMap((column) => column.fields)),
    );
    const own = entry.columns?.filter((column) => column.model === model).flatMap((column) => column.fields);
    return scalarFieldsOf(model)
        .filter((field) => !SECRET_FIELD.test(field.name) && !NEVER_EXPORTED.has(`${model}.${field.name}`))
        .filter((field) => (own ? own.includes(field.name) : !claimedElsewhere.has(field.name)))
        .filter((field) => entry.export !== 'metadata' || (field.kind === 'enum' || ['Int', 'BigInt', 'Float', 'Boolean', 'DateTime'].includes(field.type) || field.name === 'id' || ownerColumns(model).includes(field.name)))
        .map((field) => field.name);
}

async function collectModel(db: Db, entry: DataType, model: ModelName, userId: string, rowsLeft: { value: number }): Promise<ExportedModel | null> {
    const where = subjectWhere(model, userId);
    const delegate = delegateOf(db, model);
    if (!where || !delegate) return null;
    const select = Object.fromEntries(exportFields(entry, model).map((name) => [name, true]));
    if (Object.keys(select).length === 0) return null;
    const hasId = fieldsOf(model).some((field) => field.name === 'id');
    const rows: Row[] = [];
    let truncated = false;
    for (let skip = 0; ; skip += EXPORT_PAGE) {
        if (skip >= EXPORT_MAX_ROWS_PER_MODEL || rowsLeft.value <= 0) {
            truncated = (await delegate.count({ where })) > rows.length;
            break;
        }
        const take = Math.min(EXPORT_PAGE, rowsLeft.value, EXPORT_MAX_ROWS_PER_MODEL - skip);
        const page = await delegate.findMany({ where, select, take, skip, ...(hasId ? { orderBy: { id: 'asc' } } : {}) });
        for (const row of page) rows.push(Object.fromEntries(Object.entries(row).map(([key, value]) => [key, plain(value)])));
        rowsLeft.value -= page.length;
        if (page.length < take) break;
    }
    return { rows, truncated };
}

export interface ExportCollection {
    types: ExportedType[];
    truncated: boolean;
}

/** Données de la personne, type par type, ce que le serveur détient (champs E : chiffrés tels que stockés). */
export async function collectExport(db: Db, userId: string, maxRows = 200_000): Promise<ExportCollection> {
    const types: ExportedType[] = [];
    const rowsLeft = { value: maxRows };
    let truncated = false;
    for (const entry of CATALOG) {
        if (entry.theme === 'outside' || entry.export === 'none') continue;
        const models: Record<string, ExportedModel> = {};
        const sources: ModelName[] = [...entry.models, ...(entry.models.length === 0 ? (entry.columns ?? []).map((column) => column.model) : [])];
        for (const model of new Set(sources)) {
            const collected = await collectModel(db, entry, model, userId, rowsLeft);
            if (!collected) continue;
            if (collected.truncated) truncated = true;
            models[model] = collected;
        }
        if (Object.keys(models).length > 0) types.push({ dataTypeId: entry.id, label: entry.label, protection: entry.protection, mode: entry.export, models });
    }
    return { types, truncated };
}
