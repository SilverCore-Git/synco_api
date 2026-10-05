/**
 * Filtrage par permission des éléments entrant dans un rapport.
 *
 * Le rapport est généré par un cron, sans session utilisateur : rien ne
 * refait spontanément le contrôle d'accès que fait une requête HTTP. Un
 * collecteur qui interrogerait la base par simple appartenance à
 * l'organisation ferait fuiter les titres de tâches d'un espace privé — par
 * e-mail, donc hors de l'application et sans révocation possible.
 *
 * Même discipline que `notifyMentionedUsers` dans referencesService.ts, qui
 * revérifie l'accès avant de notifier une mention.
 */

import getPermission from '@/utils/getPermission.js';
import { isSpaceMember } from '@/utils/access.js';

/**
 * Décide une fois par espace plutôt qu'une fois par élément : une liste de
 * 200 tâches réparties sur 5 espaces ne doit pas produire 200 résolutions de
 * permission. getPermission a déjà un cache de 30 s, ce cache-ci borne aussi
 * le nombre d'appels à l'intérieur d'une même génération.
 */
export class SpaceAccessGate {
    private readonly cache = new Map<string, boolean>();

    constructor(private readonly userId: string, private readonly orgId: string) {}

    async canAccess(spaceId: string | null | undefined): Promise<boolean> {
        const key = spaceId ?? '';
        const cached = this.cache.get(key);
        if (cached !== undefined) return cached;

        const permission = await getPermission(this.userId, {
            orgId: this.orgId,
            ...(spaceId ? { spaceId } : {}),
        });

        // Membre de l'espace, pas seulement de l'org : un rapport « anyone »
        // envoyait par e-mail les tâches de tous les espaces (audit QA8).
        const allowed = permission !== null
            && (!spaceId || await isSpaceMember(this.userId, spaceId, permission));
        this.cache.set(key, allowed);
        return allowed;
    }

    /** Conserve l'ordre d'entrée ; `total` doit être compté sur le résultat. */
    async filter<T>(items: T[], spaceOf: (item: T) => string | null | undefined): Promise<T[]> {
        const kept: T[] = [];
        for (const item of items) {
            if (await this.canAccess(spaceOf(item))) kept.push(item);
        }
        return kept;
    }
}
