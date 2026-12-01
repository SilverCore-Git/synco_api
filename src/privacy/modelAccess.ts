import { Prisma } from '@prisma/client';
import type { ModelName } from './catalogTypes.js';

/**
 * Accès générique à un modèle Prisma par son nom (R3, R4) : comptages et lectures par pages du
 * catalogue, sans SQL brut. Le client est typé par modèle ; ici le modèle est une donnée du
 * catalogue, d'où des gardes de type plutôt qu'un `any`.
 */

export type Where = Record<string, unknown>;
export type Row = Record<string, unknown>;

export interface ModelDelegate {
    count(args?: { where?: Where }): Promise<number>;
    findMany(args: { where?: Where; orderBy?: unknown; take?: number; skip?: number; cursor?: Where; select?: Record<string, boolean> }): Promise<Row[]>;
    findFirst(args: { where?: Where; orderBy?: unknown; select?: Record<string, boolean> }): Promise<Row | null>;
}

const isDelegate = (value: unknown): value is ModelDelegate => {
    if (typeof value !== 'object' || value === null) return false;
    const candidate = value as Record<string, unknown>;
    return typeof candidate.count === 'function' && typeof candidate.findMany === 'function' && typeof candidate.findFirst === 'function';
};

/** `PrivacyRequest` → `privacyRequest`. */
export const delegateName = (model: string): string => model.charAt(0).toLowerCase() + model.slice(1);

export function delegateOf(db: object, model: ModelName): ModelDelegate | null {
    const found = (db as Record<string, unknown>)[delegateName(model)];
    return isDelegate(found) ? found : null;
}

export interface FieldInfo {
    name: string;
    type: string;
    kind: string;
    isList: boolean;
    isId: boolean;
    /** Champ `/// @encrypted` : stocké chiffré (plus long que sa valeur en clair). */
    encrypted: boolean;
    /** Colonne `@db.Text` (texte long). */
    longText: boolean;
}

const MODEL_FIELDS: ReadonlyMap<string, readonly FieldInfo[]> = new Map(
    Prisma.dmmf.datamodel.models.map((model) => [
        model.name,
        model.fields.map((field) => ({
            name: field.name, type: field.type, kind: field.kind, isList: field.isList, isId: field.isId,
            encrypted: (field.documentation ?? '').includes('@encrypted'), longText: field.nativeType?.[0] === 'Text',
        })),
    ]),
);

export const fieldsOf = (model: string): readonly FieldInfo[] => MODEL_FIELDS.get(model) ?? [];

/** Colonne qui rattache une ligne à une organisation (`orgId` ou `organizationId`), s'il y en a une. */
export function orgColumnOf(model: string): string | null {
    const fields = fieldsOf(model).filter((field) => field.kind === 'scalar' && field.type === 'String' && !field.isList);
    return fields.find((field) => field.name === 'orgId')?.name ?? fields.find((field) => field.name === 'organizationId')?.name ?? null;
}

/** Champs d'un modèle qu'une lecture complète renvoie (scalaires, énumérations), sans les relations. */
export const scalarFieldsOf = (model: string): readonly FieldInfo[] => fieldsOf(model).filter((field) => field.kind === 'scalar' || field.kind === 'enum');

/** Exécute `fn` sur `items` par groupes de `size` (limite la charge sur la base). */
export async function inChunks<T, R>(items: readonly T[], size: number, fn: (item: T) => Promise<R>): Promise<R[]> {
    const out: R[] = [];
    for (let i = 0; i < items.length; i += size) out.push(...(await Promise.all(items.slice(i, i + size).map(fn))));
    return out;
}
