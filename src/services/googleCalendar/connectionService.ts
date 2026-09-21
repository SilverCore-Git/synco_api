import { prisma } from '@/lib/prisma.js';
import getPermission from '@/utils/getPermission.js';
import { ok, fail, type ServiceResult } from '@/services/ai/serviceResult.js';
import { stopWatchChannel } from './watchService.js';
import { revokeConnection, newOAuth2Client } from './oauthClient.js';
import { decryptOAuthSecret } from '@/utils/googleCalendarCrypto.js';
import { pullConnection } from './syncService.js';

export interface ConnectionSummary {
    id: string;
    provider: string;
    externalAccountEmail: string;
    label: string | null;
    color: string | null;
    status: string;
    lastError: string | null;
    lastSyncedAt: Date | null;
    createdAt: Date;
}

export async function listConnections(userId: string, orgId: string): Promise<ServiceResult<ConnectionSummary[]>> {
    const membership = await getPermission(userId, { orgId });
    if (!membership) return fail(403, "Vous n'êtes pas membre de cette organisation.");

    const connections = await prisma.externalCalendarConnection.findMany({
        where: { userId, organizationId: orgId },
        orderBy: { createdAt: 'asc' }
    });

    return ok(connections.map(c => ({
        id: c.id,
        provider: c.provider,
        externalAccountEmail: c.externalAccountEmail,
        label: c.label,
        color: c.color,
        status: c.status,
        lastError: c.lastError,
        lastSyncedAt: c.lastSyncedAt,
        createdAt: c.createdAt
    })));
}

// Strictement personnel (voir décision produit) : seul le propriétaire de la
// connexion peut la couper — pas d'override admin en v1, à la différence du
// partage d'agenda entre collègues (CalendarAccessGrant) qui, lui, est
// explicitement collectif.
export async function disconnectConnection(userId: string, orgId: string, connectionId: string): Promise<ServiceResult<{ connectionId: string }>> {
    const connection = await prisma.externalCalendarConnection.findFirst({ where: { id: connectionId, organizationId: orgId } });
    if (!connection) return fail(404, 'Connexion introuvable.');
    if (connection.userId !== userId) return fail(403, "Cette connexion n'est pas la vôtre.");

    await stopWatchChannel(connection);

    try {
        const client = newOAuth2Client();
        await revokeConnection(client, decryptOAuthSecret(connection.refreshTokenEncrypted, connection.refreshTokenIv));
    } catch {
        // La révocation côté Google est un bonus de propreté — la suppression
        // locale ci-dessous doit réussir même si Google est injoignable.
    }

    // Les events importés depuis ce connecteur n'ont pas d'existence en
    // dehors de lui : on les supprime. Les events natifs simplement poussés
    // vers ce connecteur restent dans Synco, seule leur réplique externe est
    // coupée (cascade via la suppression de la connexion ci-dessous).
    const importedEventIds = (await prisma.externalEventMapping.findMany({
        where: { connectionId, calendarEvent: { source: 'EXTERNAL_GOOGLE' } },
        select: { calendarEventId: true }
    })).map(m => m.calendarEventId);

    if (importedEventIds.length > 0) {
        await prisma.calendarEvent.deleteMany({ where: { id: { in: importedEventIds } } });
    }

    await prisma.externalCalendarConnection.delete({ where: { id: connectionId } });

    return ok({ connectionId });
}

export async function triggerManualSync(userId: string, orgId: string, connectionId: string): Promise<ServiceResult<{ connectionId: string }>> {
    const connection = await prisma.externalCalendarConnection.findFirst({ where: { id: connectionId, organizationId: orgId } });
    if (!connection) return fail(404, 'Connexion introuvable.');
    if (connection.userId !== userId) return fail(403, "Cette connexion n'est pas la vôtre.");
    if (connection.status === 'REVOKED') return fail(409, 'Cette connexion a été révoquée, reconnectez le calendrier.');

    await pullConnection(connection);
    return ok({ connectionId });
}
