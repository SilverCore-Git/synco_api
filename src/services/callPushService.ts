import { getFirebaseMessaging, isFCMConfigured } from '../config/fcm.js';
import { prisma } from '../lib/prisma.js';
import { parseNotificationPrefs } from './notificationService.js';
import { markTokensUsed } from './pushTokenUsage.js';

/**
 * Push « appel entrant » pour l'app Android (synco_app : SyncoMessagingService.java), qui affiche une
 * notification plein écran avec sonnerie en boucle et boutons Répondre/Refuser.
 *
 * Message FCM sans bloc `notification` (données seules) : c'est l'app qui construit la notification, y
 * compris app fermée. Priorité haute et durée de vie courte : un appel remis après coup ne doit jamais
 * sonner. Envoyé à tous les appareils actifs de l'utilisateur, comme un téléphone qui sonne partout.
 * Rien de confidentiel dedans : ni secret de session ni contenu, seulement qui appelle.
 */

export type CallPushKind = 'call' | 'meet';

/** Forme utile du résultat de sendEachForMulticast (les types firebase-admin du dépôt sont partiels). */
interface MulticastResult {
    responses: { success: boolean; error?: { code?: string } }[];
}

/** Au-delà, l'appelant a de toute façon abandonné (sonnerie de 30 s côté appelant). */
const RING_TTL_MS = 35_000;

async function activeFcmTokens(userId: string): Promise<string[]> {
    const tokens = await prisma.notificationToken.findMany({
        where: { userId, platform: 'fcm', isActive: true },
        select: { token: true },
    });
    return tokens.map((t) => t.token);
}

async function sendData(userId: string, data: Record<string, string>, ttlMs: number): Promise<void> {
    const messaging = getFirebaseMessaging();
    if (!isFCMConfigured() || !messaging) return;

    const tokens = await activeFcmTokens(userId);
    if (tokens.length === 0) return;

    const res: MulticastResult = await messaging.sendEachForMulticast({
        tokens,
        data: { ...data, sentAt: String(Date.now()) },
        android: { priority: 'high', ttl: ttlMs },
    });

    // Token expiré ou app désinstallée : on le désactive pour ne plus le solliciter.
    const dead = res.responses
        .map((r: MulticastResult['responses'][number], i: number) =>
            (!r.success && r.error?.code === 'messaging/registration-token-not-registered' ? tokens[i] : null))
        .filter((t: string | null): t is string => t !== null);
    await markTokensUsed(tokens.filter((_, i) => res.responses[i]?.success === true));
    if (dead.length) {
        await prisma.notificationToken.updateMany({ where: { token: { in: dead } }, data: { isActive: false } });
    }
}

/** Fait sonner les appareils Android de `targetUserId`. Respecte la préférence « notifications push ». */
export async function sendIncomingCallPush(targetUserId: string, callerId: string, kind: CallPushKind): Promise<void> {
    try {
        const [target, caller] = await Promise.all([
            prisma.user.findUnique({ where: { id: targetUserId }, select: { notificationPreferences: true } }),
            prisma.user.findUnique({ where: { id: callerId }, select: { name: true } }),
        ]);
        if (!parseNotificationPrefs(target?.notificationPreferences).push) return;
        await sendData(targetUserId, { kind, callerId, callerName: caller?.name || 'Quelqu\'un' }, RING_TTL_MS);
    } catch (e) {
        console.error('[CALL-PUSH] envoi de l\'appel entrant impossible', e);
    }
}

/** Arrête la sonnerie (appel annulé avant réponse). */
export async function sendCallEndedPush(targetUserId: string, callerId: string, kind: CallPushKind): Promise<void> {
    try {
        await sendData(targetUserId, { kind: `${kind}_end`, callerId }, RING_TTL_MS);
    } catch (e) {
        console.error('[CALL-PUSH] envoi de fin d\'appel impossible', e);
    }
}
