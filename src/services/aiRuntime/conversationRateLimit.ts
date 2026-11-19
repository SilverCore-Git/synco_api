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
/** 09 §4 : push, 1 / 30 s par conversation. */
export const pushLimiter = new SlidingWindowLimiter(1, 30 * 1000);
