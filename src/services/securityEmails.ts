/**
 * Gabarits des alertes de sécurité du compte (adresse e-mail, code PIN,
 * appareils E2EE). Séparés des services qui les envoient pour pouvoir être
 * prévisualisés sans base de données (scripts/email-preview.ts).
 */

import { buildEmail, SECURITY_FOOTER, type BuiltEmail } from './emailBuilder.js';
import { appDomain } from './emailLayout.js';

export function buildEmailChangedEmail(newEmail: string): BuiltEmail {
    return buildEmail({
        subject: "Synco : l'adresse e-mail de votre compte a changé",
        eyebrow: 'Sécurité',
        title: 'Adresse e-mail modifiée',
        blocks: [
            { type: 'paragraph', text: ["L'adresse e-mail de votre compte Synco vient d'être remplacée par ", { strong: newEmail }, '.'] },
            { type: 'callout', tone: 'danger', title: "Ce n'était pas vous ?", text: 'Votre compte est probablement compromis : connectez-vous immédiatement et changez votre mot de passe.' },
        ],
        cta: { label: 'Ouvrir Synco', url: appDomain() },
        footer: SECURITY_FOOTER,
    });
}

export function buildPinLockoutEmail(): BuiltEmail {
    return buildEmail({
        subject: 'Synco : tentatives suspectes sur votre code PIN',
        eyebrow: 'Sécurité',
        title: 'Tentatives suspectes sur votre code PIN',
        blocks: [
            { type: 'paragraph', text: 'Plusieurs tentatives incorrectes de déverrouillage de votre code PIN ont été détectées sur votre compte.' },
            { type: 'callout', tone: 'warning', title: "Ce n'était pas vous ?", text: "Réinitialisez votre code PIN dès que possible depuis l'application." },
        ],
        cta: { label: 'Ouvrir Synco', url: appDomain() },
        footer: SECURITY_FOOTER,
    });
}

export function buildPinResetCodeEmail(code: string): BuiltEmail {
    return buildEmail({
        subject: 'Synco : confirmez la réinitialisation de votre code PIN',
        eyebrow: 'Sécurité',
        title: 'Réinitialisation de votre code PIN',
        preview: `Code de confirmation : ${code}`,
        blocks: [
            { type: 'paragraph', text: 'Une réinitialisation de votre code PIN a été demandée. Saisissez ce code dans Synco pour la confirmer :' },
            { type: 'code', value: code, caption: 'Ce code expire dans 15 minutes.' },
            { type: 'callout', tone: 'danger', title: 'Attention', text: 'Si vous confirmez, tous vos messages déjà envoyés et reçus deviendront définitivement illisibles.' },
            { type: 'paragraph', muted: true, text: "Si vous n'êtes pas à l'origine de cette demande, ignorez cet e-mail et changez votre mot de passe." },
        ],
        footer: SECURITY_FOOTER,
    });
}

export function buildPinResetDoneEmail(): BuiltEmail {
    return buildEmail({
        subject: 'Synco : votre code PIN a été réinitialisé',
        eyebrow: 'Sécurité',
        title: 'Code PIN réinitialisé',
        blocks: [
            { type: 'paragraph', text: "Votre code PIN vient d'être réinitialisé. Vos anciens messages sont désormais illisibles." },
            { type: 'callout', tone: 'danger', title: "Ce n'était pas vous ?", text: 'Changez immédiatement votre mot de passe.' },
        ],
        cta: { label: 'Ouvrir Synco', url: appDomain() },
        footer: SECURITY_FOOTER,
    });
}

/** Changement sur les appareils ou la récupération E2EE (titre et texte : MESSAGES de e2eeV4Service). */
export function buildDeviceEventEmail(title: string, body: string): BuiltEmail {
    return buildEmail({
        subject: `Synco : ${title.toLowerCase()}`,
        eyebrow: 'Sécurité',
        title,
        blocks: [
            { type: 'paragraph', text: body },
            { type: 'callout', tone: 'warning', title: "Ce n'était pas vous ?", text: 'Retirez cet appareil depuis les paramètres de sécurité et changez votre mot de passe.' },
        ],
        cta: { label: 'Ouvrir Synco', url: appDomain() },
        footer: SECURITY_FOOTER,
    });
}

const longDate = (iso: string) => new Intl.DateTimeFormat('fr-FR', { dateStyle: 'long', timeZone: 'Europe/Paris' }).format(new Date(iso));

/** Rappel de migration E2EE v5 envoyé par un administrateur Synco (D12) : notification et e-mail disent la même chose. */
export const E2EE_MIGRATION_REMINDER = (deadline: string, passed: boolean): { title: string; body: string } => ({
    title: 'Mettez à jour votre chiffrement',
    body: passed
        ? "Votre compte utilise encore l'ancienne version du chiffrement de bout en bout. Depuis le "
            + `${longDate(deadline)}, il ne reçoit plus les nouvelles clés des salons et des espaces. Ouvrez Synco, déverrouillez votre session, puis choisissez « Migrer ».`
        : "Une nouvelle version du chiffrement de bout en bout est disponible. Ouvrez Synco, déverrouillez votre session, puis choisissez « Migrer ». "
            + `À partir du ${longDate(deadline)}, un compte non migré ne recevra plus les nouvelles clés des salons et des espaces.`,
});

export function buildE2eeMigrationReminderEmail(deadline: string, passed: boolean): BuiltEmail {
    const { title, body } = E2EE_MIGRATION_REMINDER(deadline, passed);
    return buildEmail({
        subject: 'Synco : mettez à jour le chiffrement de votre compte',
        eyebrow: 'Sécurité',
        title,
        blocks: [
            { type: 'paragraph', text: body },
            { type: 'callout', tone: 'success', title: 'Vos messages sont conservés', text: 'La mise à jour se fait depuis un appareil déjà connecté. Vous continuez à lire tout votre historique.' },
            { type: 'paragraph', muted: true, text: 'Synco ne vous demandera jamais votre code PIN ni votre clé de récupération par e-mail.' },
        ],
        cta: { label: 'Ouvrir Synco', url: appDomain() },
        footer: SECURITY_FOOTER,
    });
}
