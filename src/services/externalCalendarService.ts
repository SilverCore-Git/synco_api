// Service commun aux calendriers externes connectés (Google OAuth, flux ICS
// par URL, fichier ICS uploadé) — remplace l'ancien googleCalendar/connectionService.ts,
// devenu trop étroit dès qu'un provider n'a plus de jetons OAuth à réviser.
// Les détails propres à chaque provider restent dans leur propre dossier
// (googleCalendar/, icsCalendar/) ; ce fichier ne fait que brancher dessus.
import crypto from 'crypto';
import { prisma } from '@/lib/prisma.js';
import getPermission from '@/utils/getPermission.js';
import { ok, fail, type ServiceResult } from '@/services/ai/serviceResult.js';
import { stopWatchChannel } from './googleCalendar/watchService.js';
import { revokeConnection, newOAuth2Client } from './googleCalendar/oauthClient.js';
import { assertGoogleConnection } from './googleCalendar/connectionClient.js';
import { decryptOAuthSecret } from '@/utils/googleCalendarCrypto.js';
import { pullConnection } from './googleCalendar/syncService.js';
import { fetchIcsText } from './icsCalendar/icsFetchService.js';
import { importIcsText, parseIcs } from './icsCalendar/icsSyncService.js';
import type { ExternalCalendarConnection } from '@prisma/client';

export interface ConnectionSummary {
    id: string;
    provider: string;
    externalAccountEmail: string | null;
    label: string | null;
    color: string | null;
    status: string;
    lastError: string | null;
    lastSyncedAt: Date | null;
    createdAt: Date;
}

// Aucune limite n'existait sur le nombre de connexions ICS par utilisateur
// (l'unicité ne porte que sur l'URL, contournable en variant la chaîne de
// requête) : chacune est resynchronisée toutes les heures (icsCalendarSync.ts),
// donc leur nombre dimensionne directement la charge du cycle (audit QI9).
const MAX_ICS_CONNECTIONS_PER_USER = 10;

async function assertUnderIcsConnectionLimit(userId: string, orgId: string): Promise<ServiceResult<never> | null> {
    const count = await prisma.externalCalendarConnection.count({
        where: { userId, organizationId: orgId, provider: { in: ['ICS_URL', 'ICS_FILE'] }, status: { not: 'REVOKED' } },
    });
    if (count >= MAX_ICS_CONNECTIONS_PER_USER) {
        return fail(403, `Limite de ${MAX_ICS_CONNECTIONS_PER_USER} calendriers ICS atteinte pour cette organisation.`);
    }
    return null;
}

function toSummary(c: ExternalCalendarConnection): ConnectionSummary {
    return {
        id: c.id,
        provider: c.provider,
        externalAccountEmail: c.externalAccountEmail,
        label: c.label,
        color: c.color,
        status: c.status,
        lastError: c.lastError,
        lastSyncedAt: c.lastSyncedAt,
        createdAt: c.createdAt
    };
}

export async function listConnections(userId: string, orgId: string): Promise<ServiceResult<ConnectionSummary[]>> {
    const membership = await getPermission(userId, { orgId });
    if (!membership) return fail(403, "Vous n'êtes pas membre de cette organisation.");

    const connections = await prisma.externalCalendarConnection.findMany({
        where: { userId, organizationId: orgId },
        orderBy: { createdAt: 'asc' }
    });

    return ok(connections.map(toSummary));
}

// Strictement personnel (voir décision produit) : seul le propriétaire de la
// connexion peut la couper — pas d'override admin en v1, à la différence du
// partage d'agenda entre collègues (CalendarAccessGrant) qui, lui, est
// explicitement collectif.
export async function disconnectConnection(userId: string, orgId: string, connectionId: string): Promise<ServiceResult<{ connectionId: string }>> {
    const connection = await prisma.externalCalendarConnection.findFirst({ where: { id: connectionId, organizationId: orgId } });
    if (!connection) return fail(404, 'Connexion introuvable.');
    if (connection.userId !== userId) return fail(403, "Cette connexion n'est pas la vôtre.");

    if (connection.provider === 'GOOGLE') {
        await stopWatchChannel(connection);
        try {
            const google = assertGoogleConnection(connection);
            const client = newOAuth2Client();
            await revokeConnection(client, decryptOAuthSecret(google.refreshTokenEncrypted, google.refreshTokenIv));
        } catch {
            // La révocation côté Google est un bonus de propreté — la suppression
            // locale ci-dessous doit réussir même si Google est injoignable.
        }
    }
    // ICS_URL/ICS_FILE : rien à révoquer côté fournisseur, il n'y a pas de
    // jeton ni de canal — la suppression locale ci-dessous suffit.

    // Les events importés depuis ce connecteur n'ont pas d'existence en
    // dehors de lui : on les supprime. Les events natifs simplement poussés
    // vers ce connecteur (Google uniquement) restent dans Synco, seule leur
    // réplique externe est coupée (cascade via la suppression ci-dessous).
    const importedEventIds = (await prisma.externalEventMapping.findMany({
        where: { connectionId, calendarEvent: { source: { in: ['EXTERNAL_GOOGLE', 'EXTERNAL_ICS'] } } },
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

    if (connection.provider === 'GOOGLE') {
        await pullConnection(connection);
        return ok({ connectionId });
    }

    if (connection.provider === 'ICS_FILE') {
        return fail(409, "Un fichier ICS n'a pas de resynchronisation automatique — utilisez « Remplacer le fichier ».");
    }

    // ICS_URL
    if (!connection.icsUrl) return fail(409, 'Connexion ICS invalide (URL manquante).');
    const fetchResult = await fetchIcsText(connection.icsUrl);
    if (!fetchResult.ok || fetchResult.text === undefined) {
        return fail(400, fetchResult.error || 'Échec du téléchargement du flux ICS.');
    }
    try {
        await importIcsText(connection, fetchResult.text);
        await prisma.externalCalendarConnection.update({
            where: { id: connectionId },
            data: { status: 'ACTIVE', lastError: null, lastSyncedAt: new Date() }
        });
    } catch (err) {
        return fail(400, err instanceof Error ? err.message : "Échec de l'import du flux ICS.");
    }

    return ok({ connectionId });
}

function sha256(input: string): string {
    return crypto.createHash('sha256').update(input).digest('hex');
}

export async function addIcsUrlConnection(userId: string, orgId: string, url: string, label: string | null, color: string | null): Promise<ServiceResult<ConnectionSummary>> {
    const membership = await getPermission(userId, { orgId });
    if (!membership) return fail(403, "Vous n'êtes pas membre de cette organisation.");

    const limitExceeded = await assertUnderIcsConnectionLimit(userId, orgId);
    if (limitExceeded) return limitExceeded;

    const fetchResult = await fetchIcsText(url);
    if (!fetchResult.ok || fetchResult.text === undefined) {
        return fail(400, fetchResult.error || 'Impossible de récupérer ce lien de calendrier.');
    }
    try {
        parseIcs(fetchResult.text);
    } catch (err) {
        return fail(400, err instanceof Error ? err.message : "Le contenu récupéré n'est pas un calendrier ICS valide.");
    }

    const externalCalendarId = sha256(url);
    const existing = await prisma.externalCalendarConnection.findUnique({
        where: { userId_organizationId_provider_externalCalendarId: { userId, organizationId: orgId, provider: 'ICS_URL', externalCalendarId } }
    });
    if (existing && existing.status !== 'REVOKED') return fail(409, 'Ce lien de calendrier est déjà connecté.');

    const connection = existing
        ? await prisma.externalCalendarConnection.update({
            where: { id: existing.id },
            data: { icsUrl: url, label, color, status: 'ACTIVE', lastError: null, revokedAt: null }
        })
        : await prisma.externalCalendarConnection.create({
            data: { userId, organizationId: orgId, provider: 'ICS_URL', externalCalendarId, icsUrl: url, label, color, status: 'ACTIVE' }
        });

    try {
        await importIcsText(connection, fetchResult.text);
        const synced = await prisma.externalCalendarConnection.update({
            where: { id: connection.id },
            data: { status: 'ACTIVE', lastError: null, lastSyncedAt: new Date() }
        });
        return ok(toSummary(synced));
    } catch (err) {
        // La connexion existe déjà (contenu validé, URL SSRF-safe) : on la
        // garde plutôt que de tout annuler, mais en état ERROR visible plutôt
        // que de prétendre silencieusement que le premier import a réussi.
        const errored = await prisma.externalCalendarConnection.update({
            where: { id: connection.id },
            data: { status: 'ERROR', lastError: err instanceof Error ? err.message : "Échec de l'import initial." }
        });
        return ok(toSummary(errored));
    }
}

// Change l'URL suivie par une connexion ICS_URL existante (au lieu d'en
// recréer une, ce qui casserait le fil des events déjà importés le temps
// qu'ils soient re-matérialisés) — le diff complet d'importIcsText nettoie
// naturellement tout ce qui appartenait à l'ancien flux et n'est pas dans le
// nouveau, puisqu'il ne raisonne que sur les ExternalEventMapping de CE
// connectionId, jamais sur l'URL elle-même.
export async function updateIcsUrlConnection(userId: string, orgId: string, connectionId: string, url: string, label: string | null | undefined, color: string | null | undefined): Promise<ServiceResult<ConnectionSummary>> {
    const connection = await prisma.externalCalendarConnection.findFirst({ where: { id: connectionId, organizationId: orgId } });
    if (!connection) return fail(404, 'Connexion introuvable.');
    if (connection.userId !== userId) return fail(403, "Cette connexion n'est pas la vôtre.");
    if (connection.provider !== 'ICS_URL') return fail(409, "Cette connexion n'est pas un lien ICS.");

    const fetchResult = await fetchIcsText(url);
    if (!fetchResult.ok || fetchResult.text === undefined) {
        return fail(400, fetchResult.error || 'Impossible de récupérer ce lien de calendrier.');
    }
    try {
        parseIcs(fetchResult.text);
    } catch (err) {
        return fail(400, err instanceof Error ? err.message : "Le contenu récupéré n'est pas un calendrier ICS valide.");
    }

    const externalCalendarId = sha256(url);
    if (externalCalendarId !== connection.externalCalendarId) {
        const conflict = await prisma.externalCalendarConnection.findUnique({
            where: { userId_organizationId_provider_externalCalendarId: { userId, organizationId: orgId, provider: 'ICS_URL', externalCalendarId } }
        });
        if (conflict && conflict.id !== connectionId) return fail(409, 'Ce lien de calendrier est déjà connecté.');
    }

    const updated = await prisma.externalCalendarConnection.update({
        where: { id: connectionId },
        data: {
            icsUrl: url,
            externalCalendarId,
            ...(label !== undefined && { label }),
            ...(color !== undefined && { color }),
            status: 'ACTIVE',
            lastError: null
        }
    });

    try {
        await importIcsText(updated, fetchResult.text);
        const synced = await prisma.externalCalendarConnection.update({
            where: { id: connectionId },
            data: { status: 'ACTIVE', lastError: null, lastSyncedAt: new Date() }
        });
        return ok(toSummary(synced));
    } catch (err) {
        const errored = await prisma.externalCalendarConnection.update({
            where: { id: connectionId },
            data: { status: 'ERROR', lastError: err instanceof Error ? err.message : "Échec de l'import après changement de lien." }
        });
        return ok(toSummary(errored));
    }
}

export async function addIcsFileConnection(userId: string, orgId: string, fileText: string, label: string | null, color: string | null): Promise<ServiceResult<ConnectionSummary>> {
    const membership = await getPermission(userId, { orgId });
    if (!membership) return fail(403, "Vous n'êtes pas membre de cette organisation.");

    const limitExceeded = await assertUnderIcsConnectionLimit(userId, orgId);
    if (limitExceeded) return limitExceeded;

    try {
        parseIcs(fileText);
    } catch (err) {
        return fail(400, err instanceof Error ? err.message : "Le fichier n'est pas un calendrier ICS valide.");
    }

    const connection = await prisma.externalCalendarConnection.create({
        data: {
            userId,
            organizationId: orgId,
            provider: 'ICS_FILE',
            // Aucun id externe naturel pour un fichier uploadé — généré une
            // fois, jamais recalculé (un remplacement de fichier réutilise ce
            // même connectionId, voir replaceIcsFile ci-dessous).
            externalCalendarId: crypto.randomUUID(),
            label,
            color,
            status: 'ACTIVE'
        }
    });

    try {
        await importIcsText(connection, fileText);
        const synced = await prisma.externalCalendarConnection.update({
            where: { id: connection.id },
            data: { status: 'ACTIVE', lastError: null, lastSyncedAt: new Date() }
        });
        return ok(toSummary(synced));
    } catch (err) {
        const errored = await prisma.externalCalendarConnection.update({
            where: { id: connection.id },
            data: { status: 'ERROR', lastError: err instanceof Error ? err.message : "Échec de l'import initial." }
        });
        return ok(toSummary(errored));
    }
}

export async function replaceIcsFile(userId: string, orgId: string, connectionId: string, fileText: string): Promise<ServiceResult<ConnectionSummary>> {
    const connection = await prisma.externalCalendarConnection.findFirst({ where: { id: connectionId, organizationId: orgId } });
    if (!connection) return fail(404, 'Connexion introuvable.');
    if (connection.userId !== userId) return fail(403, "Cette connexion n'est pas la vôtre.");
    if (connection.provider !== 'ICS_FILE') return fail(409, "Cette connexion n'attend pas de fichier ICS.");

    try {
        parseIcs(fileText);
    } catch (err) {
        return fail(400, err instanceof Error ? err.message : "Le fichier n'est pas un calendrier ICS valide.");
    }

    try {
        await importIcsText(connection, fileText);
        const synced = await prisma.externalCalendarConnection.update({
            where: { id: connectionId },
            data: { status: 'ACTIVE', lastError: null, lastSyncedAt: new Date() }
        });
        return ok(toSummary(synced));
    } catch (err) {
        return fail(400, err instanceof Error ? err.message : "Échec de l'import du fichier ICS.");
    }
}
