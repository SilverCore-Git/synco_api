import { LRUCache } from 'lru-cache';
import { fetchLinkPreview } from './linkPreviewFetchService.js';
import type { LinkPreviewData } from './openGraphParser.js';

export interface LinkPreviewResult {
    ok: boolean;
    preview?: LinkPreviewData;
    error?: string;
}

// Cache partagé entre tous les utilisateurs (même URL = même rendu public) :
// évite de refaire le fetch SSRF-safe à chaque message/relecture pointant
// vers le même lien. TTL court sur les échecs pour laisser une page
// temporairement indisponible redevenir prévisible rapidement.
const SUCCESS_TTL_MS = 60 * 60 * 1000; // 1h
const FAILURE_TTL_MS = 5 * 60 * 1000; // 5min

// LRUCache ne peut pas stocker null/undefined comme valeur (ça signifie
// "absent" pour le cache) — même convention que permissionCache dans
// getPermission.ts.
const cache = new LRUCache<string, LinkPreviewResult>({ max: 1000, ttl: SUCCESS_TTL_MS });

export async function getLinkPreview(urlString: string): Promise<LinkPreviewResult> {
    const cached = cache.get(urlString);
    if (cached) return cached;

    const result = await fetchLinkPreview(urlString);
    cache.set(urlString, result, { ttl: result.ok ? SUCCESS_TTL_MS : FAILURE_TTL_MS });
    return result;
}
