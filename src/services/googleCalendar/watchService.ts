import crypto from 'node:crypto';
import type { ExternalCalendarConnection } from '@prisma/client';
import { prisma } from '@/lib/prisma.js';
import { getGoogleClientForConnection } from './connectionClient.js';

const API_PUBLIC_URL = process.env.API_PUBLIC_URL || '';

// Marge de renouvellement : Google plafonne un canal `watch` à 7 jours ; on
// le renouvelle largement avant plutôt qu'au dernier moment pour tolérer un
// job de fond en retard sans jamais laisser un connecteur "aveugle".
const RENEW_BEFORE_MS = 24 * 60 * 60 * 1000;

function webhookUrlFor(connectionId: string): string | null {
    if (!API_PUBLIC_URL || !API_PUBLIC_URL.startsWith('https://')) {
        // Google exige un endpoint HTTPS public pour `events.watch` — en local
        // sans tunnel, on n'a tout simplement pas de canal push : le poller de
        // secours (googleCalendarSync.ts) prend le relais.
        return null;
    }
    return `${API_PUBLIC_URL}/api/integrations/google-calendar/webhook/${connectionId}`;
}

export function needsWatchRenewal(connection: ExternalCalendarConnection): boolean {
    if (!connection.watchExpiresAt) return true;
    return connection.watchExpiresAt.getTime() - Date.now() < RENEW_BEFORE_MS;
}

export async function ensureWatchChannel(connection: ExternalCalendarConnection): Promise<void> {
    const address = webhookUrlFor(connection.id);
    if (!address) return;

    try {
        const { calendar } = await getGoogleClientForConnection(connection);

        if (connection.watchChannelId && connection.watchResourceId) {
            await calendar.channels.stop({
                requestBody: { id: connection.watchChannelId, resourceId: connection.watchResourceId }
            }).catch(() => {});
        }

        const channelId = crypto.randomUUID();
        const result = await calendar.events.watch({
            calendarId: connection.externalCalendarId,
            requestBody: { id: channelId, type: 'web_hook', address, token: connection.webhookToken }
        });

        await prisma.externalCalendarConnection.update({
            where: { id: connection.id },
            data: {
                watchChannelId: result.data.id ?? channelId,
                watchResourceId: result.data.resourceId ?? null,
                watchExpiresAt: result.data.expiration ? new Date(Number(result.data.expiration)) : null
            }
        });
    } catch (err) {
        // Un canal push est un confort (latence), pas une garantie de sync —
        // le fallback poll couvre l'absence de canal, donc on log sans passer
        // le connecteur en erreur pour ça seul.
        console.error('[googleCalendar] ensureWatchChannel a échoué pour', connection.id, err instanceof Error ? err.message : err);
    }
}

export async function stopWatchChannel(connection: ExternalCalendarConnection): Promise<void> {
    if (!connection.watchChannelId || !connection.watchResourceId) return;
    try {
        const { calendar } = await getGoogleClientForConnection(connection);
        await calendar.channels.stop({
            requestBody: { id: connection.watchChannelId, resourceId: connection.watchResourceId }
        });
    } catch (err) {
        // Best-effort : le connecteur est de toute façon en train d'être
        // déconnecté/supprimé côté appelant, un canal qui ne se stoppe pas
        // proprement expirera de lui-même côté Google.
        console.error('[googleCalendar] stopWatchChannel a échoué pour', connection.id, err instanceof Error ? err.message : err);
    }
}
