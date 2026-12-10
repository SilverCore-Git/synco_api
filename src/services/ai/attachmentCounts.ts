import type { StoredMessage } from './types.js';

/** Mêmes plafonds que le worker du runtime (`tools/search/resources.rs`) : 5 références par message, 20 par conversation. */
export const MAX_REFS_PER_MESSAGE = 5;
export const MAX_REFS_PER_CONVERSATION = 20;
/** Types de références lisibles (15 §3.5) : jamais `dm`, `support`, `ticket`, `member`. */
const READABLE_KINDS: readonly string[] = ['thread', 'space', 'file', 'folder', 'task', 'event', 'report'];
const REF_ID = /^[A-Za-z0-9_\-.~@+]{1,100}$/;

export interface AttachmentCounts {
    /** Fiches de ressources retenues dans la conversation (bloc `resources` du prompt si > 0). */
    resources: number;
    /** Extraits de MP retenus (bloc `dm_excerpt` du prompt si > 0). */
    dmExcerpts: number;
}

/**
 * Pièces jointes réelles du transcript (15 §3.2, §5.2) : le prompt n'active `resources` et `dm_excerpt` que si le
 * transcript en porte. Même règle de plafond que le worker : une référence illisible est écartée, au plus 5 par
 * message, 20 pour la conversation, l'extrait de MP compris.
 */
export function countAttachments(messages: readonly Pick<StoredMessage, 'role' | 'attachments'>[]): AttachmentCounts {
    let room = MAX_REFS_PER_CONVERSATION;
    let resources = 0;
    let dmExcerpts = 0;
    for (const m of messages) {
        if (m.role !== 'user' || !m.attachments) continue;
        const refs = Array.isArray(m.attachments.contextRefs) ? m.attachments.contextRefs : [];
        refs.forEach((r, n) => {
            if (room > 0 && n < MAX_REFS_PER_MESSAGE && typeof r.kind === 'string' && READABLE_KINDS.includes(r.kind) && typeof r.id === 'string' && REF_ID.test(r.id)) {
                resources++;
                room--;
            }
        });
        if (m.attachments.dmExcerpt && room > 0) {
            dmExcerpts++;
            room--;
        }
    }
    return { resources, dmExcerpts };
}
