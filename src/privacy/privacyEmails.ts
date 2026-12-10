import { buildEmail, type BuiltEmail } from '@/services/emailBuilder.js';
import { appDomain } from '@/services/emailLayout.js';
import type { Alert } from './overview.js';

/**
 * E-mails du parcours RGPD (R3, R4) : TOUS passent par `buildEmail()` (jamais de texte brut), avec le
 * pied de page qui dit pourquoi la personne les reçoit. Aucun contenu de la personne, jamais de pièce
 * jointe : l'export se télécharge depuis l'app.
 */

export const REQUEST_TYPE_LABEL: Readonly<Record<string, string>> = {
    ACCESS: "droit d'accès",
    PORTABILITY: 'portabilité',
    ERASURE: 'effacement',
    RECTIFICATION: 'rectification',
    OPPOSITION: 'opposition',
    RESTRICTION: 'limitation du traitement',
};

const FOOTER = 'Vous recevez cet e-mail parce qu’une demande concerne vos données personnelles sur Synco. Il fait partie de nos obligations de transparence (RGPD).';

const longDate = (date: Date): string => date.toLocaleDateString('fr-FR', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Europe/Paris' });
const longDateTime = (date: Date): string => date.toLocaleString('fr-FR', { day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Paris' });

export function buildRequestReceivedEmail(input: { number: number; type: string; dueAt: Date }): BuiltEmail {
    const type = REQUEST_TYPE_LABEL[input.type] ?? input.type.toLowerCase();
    return buildEmail({
        subject: `Synco : votre demande R-${input.number} est enregistrée`,
        eyebrow: 'Vos données',
        title: 'Votre demande est enregistrée',
        blocks: [
            { type: 'paragraph', text: ['Nous avons bien reçu votre demande (', { strong: type }, ') sur vos données personnelles.'] },
            { type: 'details', items: [{ label: 'Référence', value: `R-${input.number}` }, { label: 'Réponse au plus tard le', value: longDate(input.dueAt) }] },
            { type: 'paragraph', muted: true, text: 'Nous vous tiendrons informé à chaque étape, par e-mail et dans l’application.' },
        ],
        cta: { label: 'Ouvrir Synco', url: appDomain() },
        footer: FOOTER,
    });
}

export function buildIdentityConfirmEmail(input: { number: number }): BuiltEmail {
    return buildEmail({
        subject: `Synco : confirmez votre demande R-${input.number}`,
        eyebrow: 'Vos données',
        title: 'Confirmez votre demande',
        blocks: [
            { type: 'paragraph', text: 'Une demande sur vos données personnelles a été enregistrée à votre nom. Pour nous assurer qu’elle vient bien de vous, confirmez-la depuis votre compte Synco (Mes données).' },
            { type: 'details', items: [{ label: 'Référence', value: `R-${input.number}` }] },
            { type: 'callout', tone: 'warning', title: 'Ce n’était pas vous ?', text: 'Ne confirmez pas : sans confirmation, nous ne donnons aucune suite à la demande.' },
        ],
        cta: { label: 'Ouvrir Synco', url: appDomain() },
        footer: FOOTER,
    });
}

export function buildSubjectFileOpenedEmail(input: { number: number; reason: string; until: Date }): BuiltEmail {
    return buildEmail({
        subject: `Synco : votre fiche a été ouverte (demande R-${input.number})`,
        eyebrow: 'Vos données',
        title: 'Votre fiche a été ouverte',
        blocks: [
            { type: 'paragraph', text: 'Pour traiter votre demande, un référent données de Synco a ouvert la fiche qui décrit ce que nous détenons sur vous.' },
            { type: 'details', items: [{ label: 'Demande', value: `R-${input.number}` }, { label: 'Ouverte jusqu’au', value: longDateTime(input.until) }] },
            { type: 'quote', text: input.reason },
            { type: 'paragraph', muted: true, text: 'La fiche ne contient que des nombres par type de donnée : aucun contenu, aucune date d’activité. Cet accès est inscrit dans l’historique que vous pouvez consulter dans Mes données.' },
        ],
        cta: { label: 'Voir l’historique des accès', url: appDomain() },
        footer: FOOTER,
    });
}

export function buildRequestExtendedEmail(input: { number: number; newDueAt: Date }): BuiltEmail {
    return buildEmail({
        subject: `Synco : délai prolongé pour votre demande R-${input.number}`,
        eyebrow: 'Vos données',
        title: 'Nous avons besoin de plus de temps',
        blocks: [
            { type: 'paragraph', text: 'La complexité de votre demande nous oblige à prolonger le délai de réponse, comme le RGPD le permet (article 12). Vous serez informé dès qu’elle sera traitée.' },
            { type: 'details', items: [{ label: 'Référence', value: `R-${input.number}` }, { label: 'Nouvelle échéance', value: longDate(input.newDueAt) }] },
        ],
        cta: { label: 'Ouvrir Synco', url: appDomain() },
        footer: FOOTER,
    });
}

export function buildRequestClosedEmail(input: { number: number; outcome: 'done' | 'refused' }): BuiltEmail {
    const done = input.outcome === 'done';
    return buildEmail({
        subject: `Synco : votre demande R-${input.number} est ${done ? 'traitée' : 'close'}`,
        eyebrow: 'Vos données',
        title: done ? 'Votre demande est traitée' : 'Votre demande est close',
        blocks: [
            {
                type: 'paragraph',
                text: done
                    ? 'Nous avons traité votre demande sur vos données personnelles.'
                    : 'Nous ne pouvons pas donner suite à votre demande. Vous pouvez saisir la CNIL si vous estimez que vos droits ne sont pas respectés.',
            },
            { type: 'details', items: [{ label: 'Référence', value: `R-${input.number}` }] },
            { type: 'paragraph', muted: true, text: 'Nous gardons la trace de cette demande 3 ans, comme preuve de notre réponse.' },
        ],
        footer: FOOTER,
    });
}

export function buildExportReadyEmail(input: { expiresAt: Date }): BuiltEmail {
    return buildEmail({
        subject: 'Synco : votre export de données est prêt',
        eyebrow: 'Vos données',
        title: 'Votre export est prêt',
        blocks: [
            { type: 'paragraph', text: 'Vous pouvez télécharger l’export de vos données depuis Synco (Mes données). Nous ne l’envoyons jamais en pièce jointe.' },
            { type: 'details', items: [{ label: 'Disponible jusqu’au', value: longDate(input.expiresAt) }] },
            { type: 'paragraph', muted: true, text: 'Les contenus chiffrés de bout en bout sont exportés tels que nous les détenons : nous ne pouvons pas les lire.' },
        ],
        cta: { label: 'Ouvrir Synco', url: appDomain() },
        footer: FOOTER,
    });
}

const ALERT_LABEL: Readonly<Record<string, string>> = {
    no_success: 'aucun succès depuis trois passages',
    consecutive_failures: 'échecs successifs',
    backlog_growing: 'l’arriéré augmente',
    request_late: 'demande en retard',
    request_due_2d: 'demande à échéance sous 2 jours',
    request_due_7d: 'demande à échéance sous 7 jours',
};

export function buildPrivacyDigestEmail(input: { alerts: readonly Alert[] }): BuiltEmail {
    return buildEmail({
        subject: `Synco : ${input.alerts.length} alerte${input.alerts.length > 1 ? 's' : ''} sur les données`,
        eyebrow: 'Données personnelles',
        title: 'Récapitulatif quotidien',
        blocks: [
            { type: 'paragraph', text: 'Le tableau de bord des données signale :' },
            { type: 'list', items: input.alerts.map((alert) => `${ALERT_LABEL[alert.code] ?? alert.code} — ${alert.jobId ?? alert.request ?? ''}`) },
            { type: 'paragraph', muted: true, text: 'Aucune donnée de personne dans ce message : seulement des identifiants de tâches et de demandes.' },
        ],
        cta: { label: 'Ouvrir le tableau de bord', url: appDomain() },
        footer: 'Récapitulatif envoyé au plus une fois par jour au responsable de la plateforme.',
    });
}
