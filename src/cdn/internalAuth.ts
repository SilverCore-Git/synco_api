import { createHmac, timingSafeEqual } from 'crypto';

/**
 * Signature HMAC-SHA256 des appels internes API ↔ CDN, identique à
 * synco_cdn/src/internal_auth.rs :
 *
 *   X-Synco-Timestamp : secondes Unix, refusé au-delà de ±60 s
 *   X-Synco-Signature : hex(HMAC(secret, MÉTHODE "\n" CHEMIN "\n" HORODATAGE "\n" CORPS))
 *
 * CHEMIN est le chemin sans paramètres, CORPS les octets exacts du corps.
 */

export const TIMESTAMP_HEADER = 'x-synco-timestamp';
export const SIGNATURE_HEADER = 'x-synco-signature';
export const MAX_CLOCK_DRIFT_SECS = 60;

export function signInternal(secret: Buffer, method: string, path: string, timestamp: number | string, body: Buffer | string): string {
    return createHmac('sha256', secret)
        .update(`${method}\n${path}\n${timestamp}\n`)
        .update(body)
        .digest('hex');
}

export function verifyInternal(
    secret: Buffer,
    method: string,
    path: string,
    timestamp: string | undefined,
    signature: string | undefined,
    body: Buffer,
    nowSecs: number = Math.floor(Date.now() / 1000),
): boolean {
    if (!timestamp || !signature || !/^\d{1,12}$/.test(timestamp) || !/^[0-9a-fA-F]{64}$/.test(signature)) {
        return false;
    }
    if (Math.abs(Number(timestamp) - nowSecs) > MAX_CLOCK_DRIFT_SECS) {
        return false;
    }
    const expected = Buffer.from(signInternal(secret, method, path, timestamp, body), 'hex');
    return timingSafeEqual(expected, Buffer.from(signature, 'hex'));
}

/** En-têtes d'une requête signée vers le CDN. */
export function internalHeaders(secret: Buffer, method: string, path: string, body: string): Record<string, string> {
    const timestamp = Math.floor(Date.now() / 1000);
    return {
        'content-type': 'application/json',
        [TIMESTAMP_HEADER]: String(timestamp),
        [SIGNATURE_HEADER]: signInternal(secret, method, path, timestamp, body),
    };
}
