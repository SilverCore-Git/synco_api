/**
 * Plafonds journaliers de la route de test de clé (revue sécurité L17-anthropic, I2) : chaque test est un appel
 * sortant vers un fournisseur, avec la clé collée par l'appelant. Plafond par utilisateur et par organisation,
 * jour UTC.
 *
 * Limite connue : les compteurs sont en mémoire du processus (l'API n'a pas de store partagé : le limiteur de débit
 * d'Express est lui aussi local). Avec N instances, le plafond effectif est N fois plus haut ; il se remet à zéro au
 * redémarrage. Les compteurs ne contiennent que des identifiants et des entiers (jamais de clé).
 */
export const KEY_TESTS_PER_USER_PER_DAY = 30;
export const KEY_TESTS_PER_ORG_PER_DAY = 300;

export interface KeyTestQuota {
    /** Prend une place ; faux (sans rien consommer) si l'un des plafonds est atteint. */
    take(orgId: string, userId: string, now: Date): boolean;
}

export function createKeyTestQuota(perUser = KEY_TESTS_PER_USER_PER_DAY, perOrg = KEY_TESTS_PER_ORG_PER_DAY): KeyTestQuota {
    let day = '';
    let users = new Map<string, number>();
    let orgs = new Map<string, number>();
    return {
        take(orgId, userId, now) {
            const today = now.toISOString().slice(0, 10);
            if (today !== day) {
                day = today;
                users = new Map();
                orgs = new Map();
            }
            const uKey = `${orgId}\u0000${userId}`;
            if ((users.get(uKey) ?? 0) >= perUser || (orgs.get(orgId) ?? 0) >= perOrg) return false;
            users.set(uKey, (users.get(uKey) ?? 0) + 1);
            orgs.set(orgId, (orgs.get(orgId) ?? 0) + 1);
            return true;
        },
    };
}
