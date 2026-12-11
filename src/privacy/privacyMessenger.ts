import type { Db } from '@/services/aiRuntime/conversationDeps.js';
import type { BuiltEmail } from '@/services/emailBuilder.js';

/**
 * Prévenir la personne (C2 §10) : notification dans l'app + e-mail `buildEmail()`. La notification est
 * une écriture en base (fiable) ; l'e-mail est au mieux (un échec SMTP ne défait pas l'action).
 */
export interface PrivacyMessenger {
    /** Notification dans l'app. Lève en cas d'échec : l'appelant décide si l'action peut continuer. */
    notify(userId: string, title: string, body: string, data: Record<string, string>): Promise<void>;
    /** E-mail à une adresse ; faux si l'envoi a échoué. Ne lève jamais. */
    email(to: string, mail: BuiltEmail): Promise<boolean>;
}

export function dbMessenger(db: Pick<Db, 'notification'>, send: (mail: { to: string; subject: string; html: string; text: string }) => Promise<boolean>): PrivacyMessenger {
    return {
        async notify(userId, title, body, data) {
            await db.notification.create({ data: { userId, type: 'CUSTOM', title, body, data } });
        },
        async email(to, mail) {
            try {
                return await send({ to, subject: mail.subject, html: mail.html, text: mail.text });
            } catch {
                return false;
            }
        },
    };
}

/** Messager de production (chargement paresseux de SMTP). */
export async function defaultMessenger(db: Pick<Db, 'notification'>): Promise<PrivacyMessenger> {
    const { sendEmail } = await import('@/services/emailService.js');
    return dbMessenger(db, (mail) => sendEmail(mail));
}
