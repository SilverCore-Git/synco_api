import { memoryContext } from './memoryContract.js';

/**
 * Enveloppe FC4 de `MK` (15 §4.4, `vectors/memory-envelope.json`) : octets signés par l'utilisateur,
 * `synco-key-envelope-v1|<ctx>|<version>|<engagement>`, ctx = `aimem:<orgId>:<userId>`.
 *
 * L'API ne connaît pas `MK` : elle ne peut pas recalculer l'engagement. Elle peut, en revanche, vérifier que la
 * SIGNATURE couvre le contexte de CETTE org et de CE utilisateur, avec la clé de signature de l'utilisateur :
 * une enveloppe copiée d'une autre org, d'un autre utilisateur ou d'une autre version, ou signée par quelqu'un
 * d'autre, est refusée avant d'être stockée. L'appareil refait le contrôle complet (engagement compris) à l'ouverture.
 */
export function memoryEnvelopeBytes(orgId: string, userId: string, mkVersion: number, commitment: string): string {
    return `synco-key-envelope-v1|${memoryContext(orgId, userId)}|${mkVersion}|${commitment}`;
}

export async function verifyMemoryEnvelope(input: {
    /** Clé publique de signature de l'utilisateur (JWK ECDSA P-256, JSON). */
    publicSignKey: string;
    orgId: string;
    userId: string;
    mkVersion: number;
    commitment: string;
    signature: string;
}): Promise<boolean> {
    try {
        const key = await crypto.subtle.importKey('jwk', JSON.parse(input.publicSignKey), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
        const message = new TextEncoder().encode(memoryEnvelopeBytes(input.orgId, input.userId, input.mkVersion, input.commitment));
        const signature = Uint8Array.from(Buffer.from(input.signature, 'base64'));
        return await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, signature, message);
    } catch {
        return false;
    }
}
