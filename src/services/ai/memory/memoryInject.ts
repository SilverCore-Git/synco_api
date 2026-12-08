import { z } from 'zod';
import { wrapUntrusted } from '@/services/ai/untrusted.js';

/**
 * Bloc mémoire du prompt système (15 §4.3), régime `server`. Format UNIQUE, rejoué par l'app (régimes client et
 * server) et par le worker du runtime (vecteurs `vectors/memory-inject.json`, générés depuis synco_app) :
 *
 *   [MÉMOIRE DE L'UTILISATEUR]
 *   <untrusted source="memory">- (preference) texte
 *   - texte</untrusted>
 *
 * Chaque souvenir tient sur UNE ligne : tous les caractères de contrôle (Cc, dont U+0085), les séparateurs U+2028 et
 * U+2029 et les marques bidirectionnelles sont remplacés par une espace ; les chevrons deviennent des entités
 * (`wrapUntrusted`). Un souvenir ne peut ni fermer l'enveloppe, ni ouvrir une ligne qui passerait pour une consigne.
 *
 * L'API ne déchiffre pas `MK` : l'app envoie les souvenirs choisis, en clair, dans `memoryContext` à CHAQUE tour. Ils
 * vont dans le prompt système de la requête au fournisseur et ne sont JAMAIS écrits dans `session.messages`.
 */

export const MEMORY_INJECT_HEADER = "[MÉMOIRE DE L'UTILISATEUR]";
export const MEMORY_INJECT_SOURCE = 'memory';
/** 20 souvenirs injectés au plus (15 §4.3), 500 caractères chacun. */
export const MEMORY_INJECT_MAX = 20;
export const MEMORY_INJECT_TEXT_MAX = 500;

export const memoryContextSchema = z
    .array(
        z
            .object({
                text: z.string().min(1).max(MEMORY_INJECT_TEXT_MAX),
                category: z.enum(['preference', 'context', 'fact']).optional(),
            })
            .strict(),
    )
    .max(MEMORY_INJECT_MAX);
export type MemoryLine = z.infer<typeof memoryContextSchema>[number];

// Cc (U+0000-U+001F, U+007F-U+009F, dont U+0085), U+2028, U+2029, marques et isolats bidirectionnels.
const FLATTEN = /[\u0000-\u001F\u007F-\u009F\u2028\u2029\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/g;

/** Texte d'un souvenir sur une ligne (espaces de bord ôtées, seulement U+0020 pour rester identique au worker). */
export const flattenMemoryText = (text: string): string => text.replace(FLATTEN, ' ').replace(/^ +| +$/g, '');

export function renderMemoryBlock(lines: readonly MemoryLine[]): string | null {
    if (lines.length === 0) return null;
    const body = lines.map((l) => `- ${l.category ? `(${l.category}) ` : ''}${flattenMemoryText(l.text)}`).join('\n');
    return `${MEMORY_INJECT_HEADER}\n${wrapUntrusted(MEMORY_INJECT_SOURCE, body)}`;
}
