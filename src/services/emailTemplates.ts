/**
 * Gabarits des e-mails de notification ponctuelle (mention, invitation à un
 * événement, tâche assignée — et GENERIC pour tout le reste quand
 * l'utilisateur a choisi de recevoir toutes ses notifications par e-mail).
 *
 * La coque — en-tête, pied, thème sombre, bouton, échappement — vit dans
 * emailLayout.ts et est partagée avec les rapports d'activité.
 */

import {
    BRAND,
    escapeHtml,
    safeUrl,
    ctaButton,
    renderShell,
} from './emailLayout.js';

export { escapeHtml };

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

export interface BuiltNotificationEmail {
    subject: string;
    html: string;
    text: string;
}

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

/**
 * Même repli que côté client (ChatUserBtn.vue, Notifications.vue...) quand
 * l'expéditeur n'a pas de photo : des initiales générées. Pas de <img @error>
 * pour rattraper en e-mail, donc l'URL doit être bonne du premier coup.
 */
function avatarUrl(sender: NotificationEmailSender | null | undefined): string {
    if (sender?.avatarUrl) return safeUrl(sender.avatarUrl);
    const name = sender?.name?.trim() || 'Synco';
    return safeUrl(`https://ui-avatars.com/api/?name=${encodeURIComponent(name)}&background=128a60&color=fff&size=96`);
}

function detailRows(details: NotificationEmailDetail[]): string {
    if (details.length === 0) return '';
    const rows = details.map(({ label, value }) => `
        <tr>
          <td class="detail-label" style="padding:0 0 4px 0;font-size:12px;line-height:16px;font-weight:600;letter-spacing:0.06em;text-transform:uppercase;color:#71717a;">
            ${escapeHtml(label)}
          </td>
        </tr>
        <tr>
          <td class="detail-value" style="padding:0 0 16px 0;font-size:15px;line-height:22px;color:#18181b;">
            ${escapeHtml(value)}
          </td>
        </tr>
    `).join('');

    return `
      <tr>
        <td style="padding:0 32px;">
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
            ${rows}
            <tr><td style="padding:0 0 8px 0;"></td></tr>
          </table>
        </td>
      </tr>
    `;
}

export function buildNotificationEmail(input: NotificationEmailInput): BuiltNotificationEmail {
    const theme = THEMES[input.kind];
    const senderName = input.sender?.name?.trim() || null;
    const context = input.context?.trim() || null;
    const details = input.details?.filter(d => d.value?.trim()) ?? [];
    const headline = theme.headline(senderName, context, input.title);
    const subject = buildSubject(input, senderName);
    const href = safeUrl(input.ctaLink);

    const senderBlock = senderName ? `
      <tr>
        <td style="padding:0 32px 20px 32px;">
          <table role="presentation" cellpadding="0" cellspacing="0" border="0">
            <tr>
              <td width="40" style="padding-right:12px;">
                <img src="${avatarUrl(input.sender)}" width="40" height="40" alt=""
                  style="display:block;width:40px;height:40px;border-radius:20px;border:0;outline:none;text-decoration:none;" />
              </td>
              <td valign="middle">
                <div class="sender-name" style="font-size:15px;line-height:20px;font-weight:600;color:#18181b;">${escapeHtml(senderName)}</div>
                ${context ? `<div class="muted" style="font-size:13px;line-height:18px;color:#71717a;">${escapeHtml(context)}</div>` : ''}
              </td>
            </tr>
          </table>
        </td>
      </tr>
    ` : '';

    // Le corps porte le contenu réel (extrait du message, intitulé de la tâche) :
    // liseré à gauche pour le détacher du texte de service qui l'entoure.
    const bodyBlock = input.body.trim() ? `
      <tr>
        <td style="padding:0 32px 24px 32px;">
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
            <tr>
              <td class="quote" style="padding:16px 18px;background-color:#f6f7f8;border-left:3px solid ${BRAND};border-radius:0 8px 8px 0;font-size:15px;line-height:23px;color:#3f3f46;">
                ${escapeHtml(input.body).replace(/\r?\n/g, '<br />')}
              </td>
            </tr>
          </table>
        </td>
      </tr>
    ` : '';

    const body = `${senderBlock}
${bodyBlock}
${detailRows(details)}

          <tr>
            <td class="pad-x" style="padding:4px 32px 28px 32px;">
              ${ctaButton(input.ctaLink, theme.ctaText)}
            </td>
          </tr>

          <tr>
            <td class="pad-x link-fallback" style="padding:0 32px 28px 32px;font-size:12px;line-height:18px;color:#a1a1aa;word-break:break-all;">
              Le bouton ne fonctionne pas ? Copiez ce lien : ${href}
            </td>
          </tr>`;

    const headlineRow = `          <tr>
            <td class="pad-x headline" style="padding:0 32px 20px 32px;font-size:22px;line-height:30px;font-weight:700;letter-spacing:-0.4px;color:#18181b;">
              ${escapeHtml(headline)}
            </td>
          </tr>`;

    const html = renderShell({
        subject,
        eyebrow: theme.eyebrow,
        preview: input.body.trim() || headline,
        body: headlineRow + '\n' + body,
        footer: 'Vous recevez cet e-mail parce que les notifications par e-mail sont activées sur votre compte Synco. '
            + 'Vous pouvez les désactiver dans <strong>Paramètres &rsaquo; Notifications</strong>.',
    });

    const textLines = [
        headline,
        '',
        ...(input.body.trim() ? [input.body.trim(), ''] : []),
        ...details.map(d => `${d.label} : ${d.value}`),
        ...(details.length > 0 ? [''] : []),
        `${theme.ctaText} : ${input.ctaLink}`,
        '',
        '—',
        'Vous recevez cet e-mail parce que les notifications par e-mail sont activées sur votre compte Synco.',
        'Vous pouvez les désactiver dans Paramètres > Notifications.',
    ];

    return { subject, html, text: textLines.join('\n') };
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
    const subject = `Invitation à rejoindre ${orgName} sur Synco`;
    const href = safeUrl(input.inviteUrl);

    const body = `
      <tr>
        <td class="pad-x headline" style="padding:0 32px 20px 32px;font-size:22px;line-height:30px;font-weight:700;letter-spacing:-0.4px;color:#18181b;">
          ${escapeHtml(headline)}
        </td>
      </tr>
      <tr>
        <td class="pad-x" style="padding:0 32px 24px 32px;font-size:15px;line-height:23px;color:#3f3f46;">
          Cliquez sur le bouton ci-dessous pour accepter l'invitation. Ce lien est personnel : il n'est utilisable qu'avec cette adresse e-mail, et expire sous 7 jours.
        </td>
      </tr>
      <tr>
        <td class="pad-x" style="padding:4px 32px 28px 32px;">
          ${ctaButton(input.inviteUrl, "Rejoindre l'organisation")}
        </td>
      </tr>
      <tr>
        <td class="pad-x link-fallback" style="padding:0 32px 28px 32px;font-size:12px;line-height:18px;color:#a1a1aa;word-break:break-all;">
          Le bouton ne fonctionne pas ? Copiez ce lien : ${href}
        </td>
      </tr>`;

    const html = renderShell({
        subject,
        eyebrow: 'Invitation',
        preview: headline,
        body,
        footer: `Vous recevez cet e-mail car quelqu'un vous a invité à rejoindre <strong>${escapeHtml(orgName)}</strong> sur Synco. Si vous ne connaissez pas cette organisation, vous pouvez ignorer ce message.`,
    });

    const text = [
        headline,
        '',
        `Rejoindre : ${input.inviteUrl}`,
        '',
        'Ce lien est personnel et expire sous 7 jours.',
    ].join('\n');

    return { subject, html, text };
}
