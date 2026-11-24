import type { StoredMessage } from './types.js';
import { getToolSpec } from './toolRegistry.js';

/**
 * Enveloppe `<untrusted source="…">…</untrusted>` (L14 §7.4) : tout résultat d'outil contenant du texte
 * écrit par un autre que l'utilisateur (message, fichier, ticket, page web) est donné au modèle comme une
 * donnée. L'enveloppe n'est qu'un garde-fou de lecture ; la vraie protection reste le plan d'action.
 */

const SOURCE_MAX = 120;

/** Source nettoyée : jamais de guillemet, de chevron ni d'espace dans l'attribut. */
export function sanitizeUntrustedSource(source: string): string {
    const clean = source.replace(/[^A-Za-z0-9:_.\-/]/g, '_').slice(0, SOURCE_MAX);
    return clean === '' ? 'unknown' : clean;
}

/**
 * Neutralise toute balise `<untrusted…>` ou `</untrusted…>` du texte (casse, espaces, retours à la ligne
 * tolérés après le chevron) pour que le contenu ne puisse ni fermer l'enveloppe ni en ouvrir une fausse.
 * Le texte reste lisible : seul le chevron d'ouverture est remplacé par son entité.
 */
const UNTRUSTED_TAG = /<(?=[\s\u200b-\u200d\ufeff]*\/?[\s\u200b-\u200d\ufeff]*untrusted)/gi;

export function neutralizeUntrustedTags(text: string): string {
    return text.replace(UNTRUSTED_TAG, '&lt;');
}

export function wrapUntrusted(source: string, text: string): string {
    return `<untrusted source="${sanitizeUntrustedSource(source)}">${neutralizeUntrustedTags(text)}</untrusted>`;
}

/** Résultat d'outil sérialisé puis enveloppé (JSON : les chevrons restent des caractères ordinaires). */
export function wrapToolResult(source: string, result: unknown): string {
    return wrapUntrusted(source, typeof result === 'string' ? result : JSON.stringify(result ?? null));
}

/**
 * Historique tel que le voit le modèle : les résultats des outils déclarés `untrusted` sont enveloppés.
 * La transcription stockée et l'interface gardent le résultat brut.
 */
export function messagesForModel(messages: StoredMessage[]): StoredMessage[] {
    const sources = new Map<string, string>();
    for (const m of messages) {
        for (const c of m.toolCalls ?? []) {
            const src = getToolSpec(c.name)?.untrusted;
            if (src) sources.set(c.id, src);
        }
    }
    if (sources.size === 0) return messages;
    return messages.map((m) => {
        const src = m.role === 'tool' && m.toolCallId ? sources.get(m.toolCallId) : undefined;
        return src === undefined ? m : { ...m, toolResult: wrapToolResult(src, m.toolResult) };
    });
}
