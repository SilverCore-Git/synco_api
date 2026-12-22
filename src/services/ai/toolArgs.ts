import { z, type ZodTypeAny } from 'zod';

/**
 * Valeur de remplissage : certains modèles renseignent TOUS les champs facultatifs, avec `" "`, `","`, `""` ou
 * `"null"` (export du 2026-12-22 : `create_task` reçu avec `spaceId`, `listId` et `parentId` à `" "`). Une chaîne
 * sans lettre ni chiffre, ou `null` / `undefined` écrit en toutes lettres, n'est jamais un identifiant ni un texte
 * voulu.
 */
export function isPlaceholderString(value: string): boolean {
    const t = value.trim().toLowerCase();
    return !/[\p{L}\p{N}]/u.test(t) || t === 'null' || t === 'undefined';
}

/** Le champ accepte d'être absent : seul un champ facultatif peut être retiré. */
const acceptsAbsent = (field: ZodTypeAny): boolean => field.safeParse(undefined).success;

/**
 * Arguments d'un appel d'outil, champs facultatifs de remplissage retirés (comme si le modèle les avait omis) et
 * entrées de remplissage retirées de leurs listes facultatives. Un champ obligatoire n'est jamais touché : sa
 * valeur de remplissage échoue à la validation, comme avant.
 */
export function dropPlaceholderArgs(schema: ZodTypeAny, args: unknown): unknown {
    if (!(schema instanceof z.ZodObject) || !args || typeof args !== 'object' || Array.isArray(args)) return args;
    const shape = schema.shape as Record<string, ZodTypeAny>;
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(args as Record<string, unknown>)) {
        const field = shape[key];
        if (!field || !acceptsAbsent(field)) { out[key] = value; continue; }
        if (typeof value === 'string' && isPlaceholderString(value)) continue;
        out[key] = Array.isArray(value) ? value.filter((v) => !(typeof v === 'string' && isPlaceholderString(v))) : value;
    }
    return out;
}
