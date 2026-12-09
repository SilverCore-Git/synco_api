import type { StoredMessage } from './types.js';
import { getToolSpec } from './toolRegistry.js';
import { toolResultForModel } from './toolResultForModel.js';

/**
 * Enveloppe `<untrusted source="…">…</untrusted>` (L14 §7.4) : tout résultat d'outil contenant du texte
 * écrit par un autre que l'utilisateur (message, fichier, ticket, page web) est donné au modèle comme une
 * donnée. L'enveloppe n'est qu'un garde-fou de lecture ; la vraie protection reste le plan d'action.
 */

const SOURCE_MAX = 120;

/** Source nettoyée : jamais de guillemet, de chevron ni d'espace dans l'attribut. */
export function sanitizeUntrustedSource(source: string): string {
    // Liste blanche ASCII : ni guillemet, ni chevron, ni espace, ni caractère de contrôle dans l'attribut.
    const clean = source.replace(/[^A-Za-z0-9:_.\-/]/g, '_').slice(0, SOURCE_MAX);
    return clean === '' ? 'unknown' : clean;
}

/**
 * Neutralise TOUS les chevrons du contenu (`<`, `>` et leurs formes pleine chasse `＜` `＞`), sans chercher de
 * motif : aucune balise ne peut donc se former, quel que soit le camouflage (espace, trait d'union
 * conditionnel, marque bidirectionnelle, lettre cyrillique, entité). Le texte reste lisible : `<` devient
 * `&lt;`, `>` devient `&gt;`.
 */
export function neutralizeUntrustedTags(text: string): string {
    return text.replace(/[<\uFF1C]/g, '&lt;').replace(/[>\uFF1E]/g, '&gt;');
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
    const names = new Map<string, string>();
    for (const m of messages) {
        for (const c of m.toolCalls ?? []) {
            names.set(c.id, c.name);
            const src = getToolSpec(c.name)?.untrusted;
            if (src) sources.set(c.id, src);
        }
    }
    // Chaque résultat part allégé (vue de l'outil, sans binaire, borné) ; la conversation garde le résultat complet.
    return messages.map((m) => {
        if (m.role !== 'tool' || !m.toolCallId) return m;
        const slim = toolResultForModel(names.get(m.toolCallId), m.toolResult);
        const src = sources.get(m.toolCallId);
        return { ...m, toolResult: src === undefined ? slim : wrapToolResult(src, slim) };
    });
}
