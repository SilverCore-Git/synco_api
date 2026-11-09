/**
 * Gabarits des e-mails de notification ponctuelle (mention, invitation à un
 * événement, tâche assignée — et GENERIC pour tout le reste quand
 * l'utilisateur a choisi de recevoir toutes ses notifications par e-mail).
 *
 * Ces gabarits ne font que choisir les mots (objet, titre, bouton) : la mise
 * en page vient des blocs de emailBuilder.ts.
 */

import { buildEmail, type BuiltEmail, type Rich } from './emailBuilder.js';

export type NotificationEmailKind = 'MENTION' | 'EVENT_INVITE' | 'EVENT_REMINDER' | 'TASK_ASSIGNED' | 'GENERIC';

export interface NotificationEmailSender {
    name?: string | null;
    avatarUrl?: string | null;
}

export interface NotificationEmailDetail {
    label: string;
    value: string;
}

export interface NotificationEmailInput {
    kind: NotificationEmailKind;
    sender?: NotificationEmailSender | null;
    /** Titre de la notification persistée — sert de repli quand le contexte manque. */
    title: string;
    /** Corps de la notification persistée (message mentionné, intitulé de tâche...). */
    body: string;
    /** Où ça se passe : nom du salon, de l'espace, de la liste. */
    context?: string | null;
    /** Lignes « clé : valeur » propres au type (date, lieu, échéance...). */
    details?: NotificationEmailDetail[];
    ctaLink: string;
}

export type BuiltNotificationEmail = BuiltEmail;

interface KindTheme {
    /** Libellé en capitales au-dessus du titre. */
    eyebrow: string;
    ctaText: string;
    /** Construit l'objet de l'e-mail et le titre affiché dans la carte. */
    headline: (senderName: string | null, context: string | null, fallback: string) => string;
}

const THEMES: Record<NotificationEmailKind, KindTheme> = {
    MENTION: {
        eyebrow: 'Mention',
        ctaText: 'Voir le message',
        headline: (senderName, context, fallback) => {
            if (!senderName) return fallback;
            return context
                ? `${senderName} vous a mentionné dans ${context}`
                : `${senderName} vous a mentionné`;
        },
    },
    EVENT_INVITE: {
        eyebrow: 'Invitation',
        ctaText: "Voir l'événement",
        headline: (senderName, _context, fallback) =>
            senderName ? `${senderName} vous a invité à un événement` : fallback,
    },
    EVENT_REMINDER: {
        eyebrow: 'Rappel',
        ctaText: "Voir l'événement",
        headline: (_senderName, _context, fallback) => fallback,
    },
    TASK_ASSIGNED: {
        eyebrow: 'Tâche assignée',
        ctaText: 'Voir la tâche',
        headline: (senderName, context, fallback) => {
            if (!senderName) return fallback;
            return context
                ? `${senderName} vous a assigné une tâche dans ${context}`
                : `${senderName} vous a assigné une tâche`;
        },
    },
    // Titre de la notification tel quel (« Nouveau message dans … », « Appel
    // manqué de … ») : chaque call site le formule déjà pour être lu seul.
    GENERIC: {
        eyebrow: 'Notification',
        ctaText: 'Ouvrir dans Synco',
        headline: (_senderName, _context, fallback) => fallback,
    },
};

/** Objet de l'e-mail : distinct du titre de la carte, il doit rester court en boîte de réception. */
function buildSubject(input: NotificationEmailInput, senderName: string | null): string {
    const what = input.body.trim() || input.title;

    if (input.kind === 'EVENT_INVITE') return `Invitation : ${what}`;
    if (input.kind === 'EVENT_REMINDER') return `Rappel : ${input.body.trim() || input.title}`;
    if (input.kind === 'TASK_ASSIGNED') return `Nouvelle tâche : ${what}`;
    if (input.kind === 'GENERIC') return input.title;

    const who = senderName ?? 'Quelqu’un';
    return input.context
        ? `${who} vous a mentionné dans ${input.context}`
        : `${who} vous a mentionné sur Synco`;
}

export function buildNotificationEmail(input: NotificationEmailInput): BuiltNotificationEmail {
    const theme = THEMES[input.kind];
    const senderName = input.sender?.name?.trim() || null;
    const context = input.context?.trim() || null;
    const headline = theme.headline(senderName, context, input.title);

    return buildEmail({
        subject: buildSubject(input, senderName),
        eyebrow: theme.eyebrow,
        title: headline,
        preview: input.body.trim() || headline,
        blocks: [
            ...(senderName ? [{ type: 'sender' as const, name: senderName, avatarUrl: input.sender?.avatarUrl, context }] : []),
            // Le corps porte le contenu réel (extrait du message, intitulé de la
            // tâche) : cité, pour le détacher du texte de service qui l'entoure.
            { type: 'quote', text: input.body },
            { type: 'details', items: input.details ?? [] },
        ],
        cta: { label: theme.ctaText, url: input.ctaLink },
        footer: [
            'Vous recevez cet e-mail parce que les notifications par e-mail sont activées sur votre compte Synco. Vous pouvez les désactiver dans ',
            { strong: 'Paramètres › Notifications' },
            '.',
        ],
    });
}

export interface OrgInviteEmailInput {
    organizationName: string;
    /** Nom de la personne qui invite, affiché dans le titre quand connu. */
    inviterName?: string | null;
    inviteUrl: string;
}

/**
 * E-mail envoyé quand un admin invite une adresse précise (section
 * « Invitations par e-mail » de MembersSettings.vue), distinct du lien
 * générique : un seul destinataire, un seul usage, d'où un gabarit dédié
 * plutôt qu'un détournement de buildNotificationEmail (pensé pour des
 * notifications liées à un expéditeur/contexte applicatif).
 */
export function buildOrgInviteEmail(input: OrgInviteEmailInput): BuiltNotificationEmail {
    const inviter = input.inviterName?.trim() || null;
    const orgName = input.organizationName;
    const headline = inviter
        ? `${inviter} vous invite à rejoindre ${orgName}`
        : `Vous êtes invité à rejoindre ${orgName}`;

    return buildEmail({
        subject: `Invitation à rejoindre ${orgName} sur Synco`,
        eyebrow: 'Invitation',
        title: headline,
        blocks: [
            { type: 'paragraph', text: "Cliquez sur le bouton ci-dessous pour accepter l'invitation. Ce lien est personnel : il n'est utilisable qu'avec cette adresse e-mail, et expire sous 7 jours." },
        ],
        cta: { label: "Rejoindre l'organisation", url: input.inviteUrl },
        footer: [
            "Vous recevez cet e-mail car quelqu'un vous a invité à rejoindre ",
            { strong: orgName },
            ' sur Synco. Si vous ne connaissez pas cette organisation, vous pouvez ignorer ce message.',
        ],
    });
}

/** Pied des e-mails de modération adressés au propriétaire d'une organisation. */
const ownerFooter = (orgName: string): Rich => [
    "Vous recevez cet e-mail en tant que propriétaire de l'organisation « ", { strong: orgName },
    " ». Pour toute question, contactez le support à l'adresse support@silvercore.fr.",
];

/** Bannissement d'une organisation, envoyé à son propriétaire. `reason` : markdown saisi par l'administrateur. */
export function buildOrgBannedEmail(orgName: string, reason?: string | null): BuiltEmail {
    return buildEmail({
        subject: `Synco : votre organisation « ${orgName} » a été bannie`,
        eyebrow: 'Modération',
        title: 'Organisation bannie',
        subtitle: orgName,
        preview: `Votre organisation ${orgName} a été bannie.`,
        blocks: [
            { type: 'paragraph', text: ['Un administrateur Synco a banni votre organisation ', { strong: orgName }, ". Elle n'est plus accessible, ni pour vous ni pour ses membres : impossible de l'ouvrir, d'y écrire ou de la modifier. Ses données restent conservées."] },
            ...(reason ? [{ type: 'callout' as const, tone: 'danger' as const, title: "Motif indiqué par l'administrateur", markdown: reason }] : []),
            { type: 'paragraph', text: ["Pour toute demande à ce sujet, contactez le support à l'adresse ", { link: 'mailto:support@silvercore.fr', label: 'support@silvercore.fr' }, '.'] },
        ],
        footer: ownerFooter(orgName),
    });
}

export function buildOrgUnbannedEmail(orgName: string, orgUrl: string): BuiltEmail {
    return buildEmail({
        subject: `Synco : votre organisation « ${orgName} » n'est plus bannie`,
        eyebrow: 'Modération',
        title: 'Bannissement levé',
        subtitle: orgName,
        preview: `Le bannissement de ${orgName} a été levé.`,
        blocks: [
            { type: 'paragraph', text: ['Un administrateur Synco a levé le bannissement de votre organisation ', { strong: orgName }, '. Elle est de nouveau accessible normalement, pour vous comme pour ses membres.'] },
        ],
        cta: { label: 'Ouvrir l’organisation', url: orgUrl },
        footer: ownerFooter(orgName),
    });
}
