import type { DataType, ModelName } from './catalogTypes.js';
import type { Db } from '@/services/aiRuntime/conversationDeps.js';
import { DATA_CATALOG } from './catalog.js';
import { delegateOf, inChunks, type Row } from './modelAccess.js';

/**
 * Taille estimée des données (R3, C2 §5), sans SQL brut : `taille ≈ count() × taille moyenne`.
 *
 * - La moyenne vient d'un échantillon de 200 lignes au plus (10 × `take: 20` à des `skip` aléatoires,
 *   colonnes scalaires seulement), mesuré sur les valeurs TELLES QUE STOCKÉES : le client de mesure n'a
 *   pas l'extension de chiffrement, on mesure le chiffré sans rien déchiffrer. Les valeurs ne sont
 *   ni gardées ni journalisées : on ne conserve qu'un nombre d'octets.
 * - Ne compte pas les index ni le surcoût PostgreSQL : l'écran affiche « ≈ », marge de ±30 %.
 * - Tourne une fois par nuit (`privacyMaintenance.ts`), une ligne `PrivacySizeSnapshot` par type.
 * - Les fichiers, eux, sont exacts (`storedFile.aggregate`, voir `overview.ts`).
 */

export const SAMPLE_PAGES = 10;
export const SAMPLE_TAKE = 20;

/** Ce que le calcul lit : implémenté sur le client sans chiffrement en production, sur une base en mémoire dans les tests. */
export interface SizeSource {
    count(model: ModelName): Promise<number>;
    sample(model: ModelName, skip: number, take: number): Promise<Row[]>;
    oldest(model: ModelName, field: string): Promise<Date | null>;
}

export function plainSource(client: object): SizeSource {
    const need = (model: ModelName) => {
        const delegate = delegateOf(client, model);
        if (!delegate) throw new Error(`size: modèle inconnu ${model}`);
        return delegate;
    };
    return {
        count: (model) => need(model).count(),
        sample: (model, skip, take) => need(model).findMany({ skip, take }),
        async oldest(model, field) {
            const row = await need(model).findFirst({ where: { [field]: { not: null } }, orderBy: { [field]: 'asc' }, select: { [field]: true } });
            const value = row?.[field];
            return value instanceof Date ? value : null;
        },
    };
}

/** Octets d'une valeur de colonne telle que stockée. */
export function valueBytes(value: unknown): number {
    if (value === null || value === undefined) return 0;
    if (typeof value === 'string') return Buffer.byteLength(value);
    if (typeof value === 'number' || typeof value === 'bigint' || value instanceof Date) return 8;
    if (typeof value === 'boolean') return 1;
    if (value instanceof Uint8Array) return value.byteLength;
    return Buffer.byteLength(JSON.stringify(value, (_key, inner: unknown) => (typeof inner === 'bigint' ? inner.toString() : inner)) ?? '');
}

export const rowBytes = (row: Row): number => Object.values(row).reduce<number>((sum, value) => sum + valueBytes(value), 0);

/** Moyenne d'octets par ligne, mesurée sur un échantillon (tout si la table est petite). */
export async function averageRowBytes(source: SizeSource, model: ModelName, count: number, rand: () => number): Promise<{ avg: number; sampled: number }> {
    if (count === 0) return { avg: 0, sampled: 0 };
    const rows: Row[] = [];
    if (count <= SAMPLE_PAGES * SAMPLE_TAKE) {
        rows.push(...(await source.sample(model, 0, SAMPLE_PAGES * SAMPLE_TAKE)));
    } else {
        const maxSkip = count - SAMPLE_TAKE;
        for (let i = 0; i < SAMPLE_PAGES; i++) rows.push(...(await source.sample(model, Math.floor(rand() * (maxSkip + 1)), SAMPLE_TAKE)));
    }
    if (rows.length === 0) return { avg: 0, sampled: 0 };
    return { avg: Math.round(rows.reduce((sum, row) => sum + rowBytes(row), 0) / rows.length), sampled: rows.length };
}

export interface SnapshotReport {
    measured: number;
    failed: string[];
}

export async function runSizeSnapshot(
    db: Pick<Db, 'privacySizeSnapshot'>,
    source: SizeSource,
    now: Date,
    rand: () => number = Math.random,
): Promise<SnapshotReport> {
    const entries = (DATA_CATALOG as readonly DataType[]).filter((entry) => entry.theme !== 'outside' && entry.models.length > 0);
    const failed: string[] = [];
    const data: Array<{ dataTypeId: string; rows: number; avgRowBytes: number; estimatedBytes: bigint; sampled: number; oldestAt: Date | null; measuredAt: Date }> = [];
    const results = await inChunks(entries, 4, async (entry) => {
        try {
            let rows = 0;
            let bytes = 0;
            let sampled = 0;
            for (const model of entry.models) {
                const count = await source.count(model);
                const { avg, sampled: taken } = await averageRowBytes(source, model, count, rand);
                rows += count;
                bytes += count * avg;
                sampled += taken;
            }
            const anchor = entry.retention.anchor;
            const oldestAt = anchor ? await source.oldest(anchor.model, anchor.field) : null;
            return { dataTypeId: entry.id, rows, avgRowBytes: rows > 0 ? Math.round(bytes / rows) : 0, estimatedBytes: BigInt(bytes), sampled, oldestAt, measuredAt: now };
        } catch {
            // Jamais le message (il pourrait citer une valeur) : l'identifiant du type suffit.
            failed.push(entry.id);
            return null;
        }
    });
    for (const result of results) if (result) data.push(result);
    if (data.length > 0) await db.privacySizeSnapshot.createMany({ data });
    return { measured: data.length, failed };
}
