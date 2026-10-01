import { calendar, calendar_v3 } from '@googleapis/calendar';
import type { OAuth2Client } from 'google-auth-library';
import type { ExternalCalendarConnection } from '@prisma/client';
import { prisma } from '@/lib/prisma.js';
import { decryptOAuthSecret, encryptOAuthSecret } from '@/utils/googleCalendarCrypto.js';
import { newOAuth2Client } from './oauthClient.js';

export interface GoogleClient {
    auth: OAuth2Client;
    calendar: calendar_v3.Calendar;
}

// Les champs OAuth sont nullable au niveau du schéma depuis l'ajout des
// providers ICS (qui n'en ont pas) — mais toute connexion provider=GOOGLE en
// a forcément un jeu complet (posés à la création OAuth, jamais partiels).
// Ce type + le garde ci-dessous font barrière une bonne fois pour toutes
// plutôt que de parsemer des assertions non-null dans chaque appelant.
export type GoogleConnection = ExternalCalendarConnection & {
    accessTokenEncrypted: string;
    accessTokenIv: string;
    refreshTokenEncrypted: string;
    refreshTokenIv: string;
    tokenExpiresAt: Date;
};

export function assertGoogleConnection(connection: ExternalCalendarConnection): GoogleConnection {
    if (
        connection.provider !== 'GOOGLE' ||
        !connection.accessTokenEncrypted ||
        !connection.accessTokenIv ||
        !connection.refreshTokenEncrypted ||
        !connection.refreshTokenIv ||
        !connection.tokenExpiresAt
    ) {
        throw new Error(`La connexion ${connection.id} n'est pas une connexion Google valide (jetons OAuth manquants).`);
    }
    return connection as GoogleConnection;
}

/**
 * Construit un client Google authentifié pour une connexion donnée. Le
 * rafraîchissement du access token est automatique (google-auth-library) ;
 * on persiste le nouveau token dès qu'il est émis pour ne jamais repartir du
 * refresh token à chaque appel (et parce que Google peut, rarement, faire
 * tourner le refresh token lui-même).
 */
export async function getGoogleClientForConnection(rawConnection: ExternalCalendarConnection): Promise<GoogleClient> {
    const connection = assertGoogleConnection(rawConnection);
    const client = newOAuth2Client();

    client.setCredentials({
        access_token: decryptOAuthSecret(connection.accessTokenEncrypted, connection.accessTokenIv),
        refresh_token: decryptOAuthSecret(connection.refreshTokenEncrypted, connection.refreshTokenIv),
        expiry_date: connection.tokenExpiresAt.getTime()
    });

    client.on('tokens', (tokens) => {
        const data: { accessTokenEncrypted?: string; accessTokenIv?: string; refreshTokenEncrypted?: string; refreshTokenIv?: string; tokenExpiresAt?: Date } = {};

        if (tokens.access_token && tokens.expiry_date) {
            const enc = encryptOAuthSecret(tokens.access_token);
            data.accessTokenEncrypted = enc.ciphertext;
            data.accessTokenIv = enc.iv;
            data.tokenExpiresAt = new Date(tokens.expiry_date);
        }
        if (tokens.refresh_token) {
            const enc = encryptOAuthSecret(tokens.refresh_token);
            data.refreshTokenEncrypted = enc.ciphertext;
            data.refreshTokenIv = enc.iv;
        }
        if (Object.keys(data).length === 0) return;

        prisma.externalCalendarConnection.update({ where: { id: connection.id }, data }).catch(() => {});
    });

    return { auth: client, calendar: calendar({ version: 'v3', auth: client }) };
}

// Le refresh token a été rejeté (révoqué côté Google, ou compte supprimé) —
// distinct d'une erreur réseau/quota transitoire : ce statut arrête les
// tentatives de sync automatique jusqu'à ce que l'utilisateur reconnecte.
export function isInvalidGrantError(err: unknown): boolean {
    const message = (err as { message?: string; response?: { data?: { error?: string } } })?.response?.data?.error
        ?? (err as { message?: string })?.message
        ?? '';
    return typeof message === 'string' && message.includes('invalid_grant');
}

export async function markConnectionError(connectionId: string, err: unknown): Promise<void> {
    const revoked = isInvalidGrantError(err);
    await prisma.externalCalendarConnection.update({
        where: { id: connectionId },
        data: {
            status: revoked ? 'REVOKED' : 'ERROR',
            // Jamais le détail brut de l'erreur Google (peut contenir des
            // paramètres de requête) — seulement un message générique interne.
            lastError: revoked ? 'Accès révoqué côté Google — reconnexion nécessaire.' : "Échec du dernier appel à l'API Google Calendar.",
            ...(revoked ? { revokedAt: new Date() } : {})
        }
    }).catch(() => {});
}
