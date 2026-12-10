import { getToolSpec } from './toolRegistry.js';

/**
 * Ce qu'un résultat d'outil coûte au modèle : le moins possible. Le résultat complet reste dans la conversation et
 * s'affiche à l'utilisateur ; au moment d'appeler le fournisseur, on n'en envoie que l'utile :
 *  1. la vue déclarée par l'outil (`modelView`), si elle existe ;
 *  2. sans images ni binaire : `data:` (logos, avatars, pièces jointes) et longs blocs base64 → une mention ;
 *  3. borné : au-delà de `MAX_RESULT_CHARS`, coupé, avec une note qui dit comment obtenir la suite.
 * Un seul résultat de `list_spaces` avec des logos importés dépassait sinon les 128 000 tokens d'OpenAI.
 */

/** ≈ 25 000 tokens : un fichier texte lu reste lisible, un résultat démesuré ne remplit pas le contexte. */
export const MAX_RESULT_CHARS = 100_000;
/** Une chaîne base64 plus longue n'apporte rien au modèle. */
const BASE64_MIN_CHARS = 512;
const BASE64_RE = /^[A-Za-z0-9+/=\r\n]+$/;

const omitted = (s: string): string => {
    const mime = /^data:([^;,]+)/.exec(s)?.[1];
    return mime ? `[${mime.startsWith('image/') ? 'image' : 'donnée binaire'} omise : ${mime}]` : '[donnée binaire omise]';
};

/** Remplace images et binaire, récursivement, sans toucher au reste. */
export function stripBinary(value: unknown, depth = 0): unknown {
    if (typeof value === 'string') {
        if (value.startsWith('data:') && value.length > 64) return omitted(value);
        if (value.length >= BASE64_MIN_CHARS && !/\s{2}/.test(value) && BASE64_RE.test(value)) return omitted(value);
        return value;
    }
    if (depth > 20 || value === null || typeof value !== 'object') return value;
    if (Array.isArray(value)) return value.map((v) => stripBinary(v, depth + 1));
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = stripBinary(v, depth + 1);
    return out;
}

/** Résultat tel qu'envoyé au modèle (objet, ou texte coupé si trop long). */
export function toolResultForModel(toolName: string | undefined, result: unknown): unknown {
    const view = toolName ? getToolSpec(toolName)?.modelView : undefined;
    let slim: unknown = result;
    if (view && result && typeof result === 'object' && !('error' in (result as object))) {
        try { slim = view(result); } catch { slim = result; }
    }
    slim = stripBinary(slim);
    const text = typeof slim === 'string' ? slim : JSON.stringify(slim ?? null);
    if (text.length <= MAX_RESULT_CHARS) return slim;
    return `${text.slice(0, MAX_RESULT_CHARS)}\n[… résultat coupé : ${text.length - MAX_RESULT_CHARS} caractères de plus. Affine la demande (filtre, pagination, cursor) pour voir la suite.]`;
}
