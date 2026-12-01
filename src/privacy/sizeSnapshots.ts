import type { DataType, ModelName } from './catalogTypes.js';
import type { Db } from '@/services/aiRuntime/conversationDeps.js';
import { DATA_CATALOG } from './catalog.js';
import { delegateOf, inChunks, scalarFieldsOf, type FieldInfo } from './modelAccess.js';

/**
 * Taille ESTIMÉE des données (R3, C2 §5, PC125), sans SQL brut et SANS LIRE AUCUNE VALEUR :
 * `taille ≈ count() × taille théorique d'une ligne`, la taille théorique venant des seuls TYPES des
 * colonnes (schéma Prisma) : entier 4 octets, date 8, texte court 48, texte long 400, champ chiffré
 * plus long que son clair, etc. Aucune ligne n'est lue, donc rien à journaliser ni à protéger.
 *
 * - C'est un ORDRE DE GRANDEUR (±50 % ou plus : les textes réels varient beaucoup, les index et le
 *   surcoût PostgreSQL ne sont pas comptés). L'écran affiche « ≈ ».
 * - Pour une mesure précise, un référent lance une « étude » (`sizeStudy.ts`) qui parcourt les
 *   données en tâche de fond.
 * - Tourne une fois par nuit (`privacyMaintenance.ts`), une ligne `PrivacySizeSnapshot` par type.
 * - La seule valeur lue est la date de l'élément le plus ancien d'une durée (`oldest`, une colonne
 *   de date), pour afficher la prochaine suppression ; jamais un contenu.
 * - Les fichiers, eux, sont exacts (`storedFile.aggregate`, voir `overview.ts`).
 */

/** Octets théoriques d'un champ (ordre de grandeur, pas une mesure). */
export function theoreticalFieldBytes(field: FieldInfo): number {
    let size: number;
    if (field.kind === 'enum') size = 8;
    else if (field.type === 'Int') size = 4;
    else if (field.type === 'Float' || field.type === 'BigInt' || field.type === 'DateTime') size = 8;
    else if (field.type === 'Boolean') size = 1;
    else if (field.type === 'Json') size = 200;
    else if (field.type === 'Bytes') size = 128;
    else if (field.type === 'String') {
        // Identifiants et clés étrangères (uuid, cuid) : 36 octets ; autres chaînes : 48 ; texte long : 400.
        const identifier = field.isId || /(^id$|Id$|Ids$)/.test(field.name);
        size = field.longText ? 400 : identifier ? 36 : 48;
        // Un champ chiffré (AES-GCM + base64 + métadonnées) est environ 2,5 fois plus long que son clair.
        if (field.encrypted) size = Math.round(size * 2.5);
    } else size = 16;
    return field.isList ? size * 4 : size;
}

export function theoreticalRowBytes(model: ModelName): number {
    return scalarFieldsOf(model).reduce((sum, field) => sum + theoreticalFieldBytes(field), 0);
}

/** Ce que le calcul lit : un comptage et la date la plus ancienne. */
export interface SizeSource {
    count(model: ModelName): Promise<number>;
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
        async oldest(model, field) {
            // Pas de filtre `not: null` : Prisma le refuse sur une colonne obligatoire. En tri croissant, PostgreSQL range
            // les NULL en dernier : la première ligne porte la plus ancienne date non nulle (ou null si toutes le sont).
            const row = await need(model).findFirst({ orderBy: { [field]: 'asc' }, select: { [field]: true } });
            const value = row?.[field];
            return value instanceof Date ? value : null;
        },
    };
}

export interface SnapshotReport {
    measured: number;
    failed: string[];
}

export async function runSizeSnapshot(db: Pick<Db, 'privacySizeSnapshot'>, source: SizeSource, now: Date): Promise<SnapshotReport> {
    const entries = (DATA_CATALOG as readonly DataType[]).filter((entry) => entry.theme !== 'outside' && entry.models.length > 0);
    const failed: string[] = [];
    const data: Array<{ dataTypeId: string; rows: number; avgRowBytes: number; estimatedBytes: bigint; sampled: number; oldestAt: Date | null; measuredAt: Date }> = [];
    const results = await inChunks(entries, 4, async (entry) => {
        try {
            let rows = 0;
            let bytes = 0;
            for (const model of entry.models) {
                const count = await source.count(model);
                rows += count;
                bytes += count * theoreticalRowBytes(model);
            }
            const anchor = entry.retention.anchor;
            const oldestAt = anchor ? await source.oldest(anchor.model, anchor.field) : null;
            return { dataTypeId: entry.id, rows, avgRowBytes: rows > 0 ? Math.round(bytes / rows) : 0, estimatedBytes: BigInt(bytes), sampled: 0, oldestAt, measuredAt: now };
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
