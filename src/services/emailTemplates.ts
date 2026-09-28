/**
 * Gabarits des e-mails de notification Synco.
 *
 * Contraintes propres à l'e-mail, qui expliquent la forme du HTML ci-dessous :
 *  - mise en page en <table> et styles *inline* : Outlook (moteur Word) ignore
 *    flex/grid et Gmail retire une partie de ce qui est dans <style>, donc rien
 *    de structurel ne doit dépendre de la feuille de styles ;
 *  - le <style> ne sert qu'au thème sombre et au responsive, deux améliorations
 *    facultatives : un client qui les ignore affiche quand même la version
 *    claire correctement ;
 *  - tout texte venant de la base (titre de salon, de tâche, d'événement, nom
 *    d'utilisateur) passe par escapeHtml() — ces champs sont saisis librement
 *    et finissaient sinon interpolés tels quels dans le HTML.
 */

export type NotificationEmailKind = 'MENTION' | 'EVENT_INVITE' | 'TASK_ASSIGNED';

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

const BRAND = '#16ac77';
const BRAND_DARK = '#0d7551';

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
};

/** Objet de l'e-mail : distinct du titre de la carte, il doit rester court en boîte de réception. */
function buildSubject(input: NotificationEmailInput, senderName: string | null): string {
    const what = input.body.trim() || input.title;

    if (input.kind === 'EVENT_INVITE') return `Invitation : ${what}`;
    if (input.kind === 'TASK_ASSIGNED') return `Nouvelle tâche : ${what}`;

    const who = senderName ?? 'Quelqu’un';
    return input.context
        ? `${who} vous a mentionné dans ${input.context}`
        : `${who} vous a mentionné sur Synco`;
}

export function escapeHtml(value: string): string {
    return value
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

/** Les URL partent dans href/src : on bloque tout ce qui n'est pas http(s) (javascript:, data:...). */
function safeUrl(url: string): string {
    try {
        const parsed = new URL(url);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '#';
        return escapeHtml(parsed.toString());
    } catch {
        return '#';
    }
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

/** Texte de prévisualisation affiché par la boîte de réception après l'objet. */
function preheader(text: string): string {
    return `
      <div class="preheader" style="display:none;font-size:1px;line-height:1px;max-height:0;max-width:0;opacity:0;overflow:hidden;mso-hide:all;">
        ${escapeHtml(text)}
      </div>
      <div style="display:none;max-height:0;overflow:hidden;">&#8202;&zwnj;&nbsp;&#8203;&#847;&#8202;&zwnj;&nbsp;&#8203;&#847;&#8202;&zwnj;&nbsp;&#8203;&#847;&#8202;&zwnj;&nbsp;&#8203;&#847;</div>
    `;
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

/** Bouton « bulletproof » : le bloc VML sert uniquement à Outlook, qui n'arrondit pas un <a>. */
function ctaButton(link: string, label: string): string {
    const href = safeUrl(link);
    return `
      <table role="presentation" cellpadding="0" cellspacing="0" border="0">
        <tr>
          <td align="center" bgcolor="${BRAND}" style="border-radius:10px;">
            <!--[if mso]>
            <v:roundrect xmlns:v="urn:schemas-microsoft-com:vml" xmlns:w="urn:schemas-microsoft-com:office:word"
              href="${href}" style="height:44px;v-text-anchor:middle;width:220px;" arcsize="23%" stroke="f" fillcolor="${BRAND}">
              <w:anchorlock/>
              <center style="color:#ffffff;font-family:Arial,sans-serif;font-size:15px;font-weight:bold;">${escapeHtml(label)}</center>
            </v:roundrect>
            <![endif]-->
            <!--[if !mso]><!-- -->
            <a href="${href}" style="display:inline-block;padding:13px 28px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;font-size:15px;line-height:18px;font-weight:600;color:#ffffff;text-decoration:none;border-radius:10px;background-color:${BRAND};">
              ${escapeHtml(label)}
            </a>
            <!--<![endif]-->
          </td>
        </tr>
      </table>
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

    const html = `<!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.0 Transitional//EN" "http://www.w3.org/TR/xhtml1/DTD/xhtml1-transitional.dtd">
<html xmlns="http://www.w3.org/1999/xhtml" lang="fr">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta http-equiv="X-UA-Compatible" content="IE=edge" />
  <meta name="color-scheme" content="light dark" />
  <meta name="supported-color-schemes" content="light dark" />
  <title>${escapeHtml(subject)}</title>
  <!--[if mso]>
  <noscript><xml><o:OfficeDocumentSettings><o:PixelsPerInch>96</o:PixelsPerInch></o:OfficeDocumentSettings></xml></noscript>
  <![endif]-->
  <style>
    body, table, td, a { -webkit-text-size-adjust:100%; -ms-text-size-adjust:100%; }
    table, td { mso-table-lspace:0pt; mso-table-rspace:0pt; }
    img { -ms-interpolation-mode:bicubic; border:0; outline:none; text-decoration:none; }
    a { color:${BRAND_DARK}; }

    @media only screen and (max-width:620px) {
      .card { border-radius:0 !important; }
      .pad-x { padding-left:20px !important; padding-right:20px !important; }
      .headline { font-size:20px !important; line-height:27px !important; }
    }

    @media (prefers-color-scheme: dark) {
      .body-bg { background-color:#0b0c0d !important; }
      .card { background-color:#151718 !important; border-color:#26292b !important; }
      .headline, .sender-name, .detail-value { color:#f4f4f5 !important; }
      .muted, .detail-label { color:#9ca3af !important; }
      .quote { background-color:#1d2021 !important; color:#d4d4d8 !important; }
      .footer { background-color:#101112 !important; border-color:#26292b !important; color:#8b9096 !important; }
      .footer a { color:#4ade9f !important; }
      .link-fallback { color:#8b9096 !important; }
    }
    [data-ogsc] .body-bg { background-color:#0b0c0d !important; }
    [data-ogsc] .card { background-color:#151718 !important; border-color:#26292b !important; }
    [data-ogsc] .headline, [data-ogsc] .sender-name, [data-ogsc] .detail-value { color:#f4f4f5 !important; }
    [data-ogsc] .muted, [data-ogsc] .detail-label { color:#9ca3af !important; }
    [data-ogsc] .quote { background-color:#1d2021 !important; color:#d4d4d8 !important; }
    [data-ogsc] .footer { background-color:#101112 !important; border-color:#26292b !important; color:#8b9096 !important; }
  </style>
</head>
<body class="body-bg" style="margin:0;padding:0;width:100%;background-color:#f1f3f4;">
  ${preheader(input.body.trim() || headline)}
  <table role="presentation" class="body-bg" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:#f1f3f4;">
    <tr>
      <td align="center" style="padding:32px 12px;">
        <table role="presentation" class="card" width="600" cellpadding="0" cellspacing="0" border="0"
          style="width:600px;max-width:600px;background-color:#ffffff;border:1px solid #e6e8ea;border-radius:16px;overflow:hidden;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;">

          <tr>
            <td style="height:4px;line-height:4px;font-size:0;background-color:${BRAND};">&nbsp;</td>
          </tr>

          <tr>
            <td class="pad-x" style="padding:28px 32px 20px 32px;">
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
                <tr>
                  <td style="font-size:17px;line-height:22px;font-weight:700;letter-spacing:-0.3px;color:${BRAND_DARK};">
                    Synco
                  </td>
                  <td align="right" class="muted" style="font-size:11px;line-height:16px;font-weight:700;letter-spacing:0.1em;text-transform:uppercase;color:#71717a;">
                    ${escapeHtml(theme.eyebrow)}
                  </td>
                </tr>
              </table>
            </td>
          </tr>

          <tr>
            <td class="pad-x headline" style="padding:0 32px 20px 32px;font-size:22px;line-height:30px;font-weight:700;letter-spacing:-0.4px;color:#18181b;">
              ${escapeHtml(headline)}
            </td>
          </tr>

          ${senderBlock}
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
          </tr>

          <tr>
            <td class="footer" style="padding:20px 32px;background-color:#fafafa;border-top:1px solid #eceef0;font-size:12px;line-height:19px;color:#8b9096;">
              Vous recevez cet e-mail parce que les notifications par e-mail sont activées sur votre compte Synco.
              Vous pouvez les désactiver dans <strong>Paramètres &rsaquo; Notifications</strong>.
            </td>
          </tr>

        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;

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
