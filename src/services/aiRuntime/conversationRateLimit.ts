import { LRUCache } from 'lru-cache';

/**
 * Limiteur à fenêtre glissante en mémoire (09 §4). Même limite que les autres caches en mémoire
 * de l'API : un déploiement multi-instance devra le partager.
 */
export class SlidingWindowLimiter {
    private readonly hits: LRUCache<string, number[]>;

    constructor(private readonly max: number, private readonly windowMs: number, capacity = 10_000) {
        this.hits = new LRUCache<string, number[]>({ max: capacity });
    }

    /** `true` si l'action est permise (et la compte). */
    take(key: string, now: number = Date.now()): boolean {
        const recent = (this.hits.get(key) ?? []).filter((t) => now - t < this.windowMs);
        if (recent.length >= this.max) {
            this.hits.set(key, recent);
            return false;
        }
        recent.push(now);
        this.hits.set(key, recent);
        return true;
    }

    /** Rend la dernière action comptée pour `key` (action finalement non effectuée). */
    release(key: string): void {
        const recent = this.hits.get(key);
        if (!recent?.length) return;
        recent.pop();
        if (recent.length) this.hits.set(key, recent);
        else this.hits.delete(key);
    }

    reset(): void {
        this.hits.clear();
    }
}

/** 09 §4 : dépôt de délégations, 10 / h par utilisateur. */
export const delegationDepositLimiter = new SlidingWindowLimiter(10, 60 * 60 * 1000);
/** 09 §4 : ajout d'entrées (client), 1 requête / 5 s — rafale de 3 tolérée. */
export const entriesAddLimiter = new SlidingWindowLimiter(3, 15 * 1000);
/** 09 §4 : boîte de réception, 20 dépôts / 10 s par conversation. */
export const inboxDepositLimiter = new SlidingWindowLimiter(20, 10 * 1000);
/** 13 §5.1 : dépôt d'artefacts, 10 / min par conversation (en plus du limiteur du canal). */
export const artifactDepositLimiter = new SlidingWindowLimiter(10, 60 * 1000);
/**
 * Push demandé par le runtime (07 §7). Révisé par L03d (Q19 / PC21 : « quand l'agent pose une question,
 * on a une notification ») : la limite de 09 §4 (1 / 30 s par conversation, tous types confondus)
 * PERDAIT la notification d'une question posée moins de 30 s après une autre notification (confirmation
 * acceptée puis nouvelle question, par exemple). Désormais :
 *   - une notification par ENTRÉE dans l'état qu'elle annonce (`pushOnceLimiter`, clé = conversation,
 *     type, `statusChangedAt`) : un doublon est ignoré (`sent: false`), jamais une nouvelle entrée ;
 *   - un plafond de sécurité par conversation (`pushLimiter`, 6 / min) contre un worker défaillant ;
 *     chaque entrée d'état exige déjà une écriture du worker qui détient le bail.
 * Ordre (relecture I1) : plafond d'abord ; le jeton « une fois » n'est acquis qu'ensuite et RENDU si
 * l'envoi échoue, pour qu'une question refusée (429) ou dont l'envoi a levé soit notifiée au nouvel essai.
 */
export const pushLimiter = new SlidingWindowLimiter(6, 60 * 1000);
export const pushOnceLimiter = new SlidingWindowLimiter(1, 7 * 24 * 60 * 60 * 1000);
