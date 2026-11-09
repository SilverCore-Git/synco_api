/**
 * Coque commune à tous les e-mails Synco — notifications ponctuelles comme
 * rapports d'activité.
 *
 * Contraintes propres à l'e-mail, qui expliquent la forme du HTML :
 *  - mise en page en <table> et styles *inline* : Outlook (moteur Word) ignore
 *    flex/grid et Gmail retire une partie de ce qui est dans <style>, donc rien
 *    de structurel ne doit dépendre de la feuille de styles ;
 *  - le <style> ne sert qu'au thème sombre et au responsive, deux améliorations
 *    facultatives : un client qui les ignore affiche quand même la version
 *    claire correctement ;
 *  - tout texte venant de la base (titre de salon, de tâche, d'événement, nom
 *    d'utilisateur, intitulé de section personnalisé) passe par escapeHtml().
 */

import { marked } from 'marked';

export const BRAND = '#16ac77';
export const BRAND_DARK = '#0d7551';
/** Bandeau d'en-tête : la bannière est blanche, elle exige un fond sombre. */
export const BRAND_DEEP = '#062d1f';

/** Encres et surfaces du contenu de la carte — seule source des gris, pour
 *  que tous les e-mails partagent exactement la même typographie. Le thème
 *  sombre les remplace via les classes de EMAIL_STYLE. */
export const INK = '#141b22';
export const INK_BODY = '#3f4b54';
export const INK_SOFT = '#5b6472';
export const INK_FAINT = '#9aa3ad';
export const RULE = '#e9ecef';
export const SURFACE = '#f6f7f8';

/** Tons sémantiques des puces et liserés. Assez contrastés pour rester
 *  lisibles sur fond clair comme sur fond sombre, les clients e-mail
 *  n'appliquant pas tous le thème sombre aux couleurs inline. */
export type Tone = 'default' | 'danger' | 'warning' | 'success' | 'muted';

export const TONES: Record<Tone, { fg: string; bg: string; solid: string }> = {
    default: { fg: '#0d7551', bg: '#e7f6f0', solid: '#16ac77' },
    danger:  { fg: '#b42318', bg: '#fdeceb', solid: '#e5484d' },
    warning: { fg: '#a15c07', bg: '#fdf3e4', solid: '#f0a02a' },
    success: { fg: '#0d7551', bg: '#e7f6f0', solid: '#16ac77' },
    muted:   { fg: '#5b6472', bg: '#f0f2f4', solid: '#98a2b3' },
};

export function escapeHtml(value: string): string {
    return value
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

/**
 * Convertit un texte markdown saisi par un administrateur (motif de
 * bannissement...) en HTML pour un e-mail — équivalent côté serveur de
 * SimpleMarkdown.vue (synco_app), sans DOMPurify : il n'y a pas de DOM côté
 * serveur. La sûreté vient d'un ordre précis : le texte source est échappé
 * via escapeHtml() AVANT d'être tokenisé par marked, donc aucune balise
 * brute qu'il contiendrait ne peut en sortir — seules les balises que marked
 * génère lui-même depuis la syntaxe markdown (gras, listes, liens...)
 * apparaissent dans le résultat. Le remplacement final neutralise le seul
 * schéma d'URL qu'un lien markdown ([texte](url)) pourrait introduire sans
 * passer par safeUrl().
 */
export function renderMarkdownEmail(text: string): string {
    const html = marked.parse(escapeHtml(text), { breaks: true, gfm: true, async: false }) as string;
    return html.replace(/href="\s*javascript:[^"]*"/gi, 'href="#"');
}

/** Les URL partent dans href/src : on bloque tout ce qui n'est pas http(s) ou
 *  mailto (javascript:, data:...). */
export function safeUrl(url: string): string {
    try {
        const parsed = new URL(url);
        if (!['http:', 'https:', 'mailto:'].includes(parsed.protocol)) return '#';
        return escapeHtml(parsed.toString());
    } catch {
        return '#';
    }
}

/** Texte de prévisualisation affiché par la boîte de réception après l'objet. */
export function preheader(text: string): string {
    return `
      <div class="preheader" style="display:none;font-size:1px;line-height:1px;max-height:0;max-width:0;opacity:0;overflow:hidden;mso-hide:all;">
        ${escapeHtml(text)}
      </div>
      <div style="display:none;max-height:0;overflow:hidden;">&#8202;&zwnj;&nbsp;&#8203;&#847;&#8202;&zwnj;&nbsp;&#8203;&#847;&#8202;&zwnj;&nbsp;&#8203;&#847;&#8202;&zwnj;&nbsp;&#8203;&#847;</div>
    `;
}

/** Bouton « bulletproof » : le bloc VML sert uniquement à Outlook, qui n'arrondit pas un <a>. */
export function ctaButton(link: string, label: string): string {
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

/** Feuille de styles partagée : thème sombre et responsive uniquement. */
export const EMAIL_STYLE = `body, table, td, a { -webkit-text-size-adjust:100%; -ms-text-size-adjust:100%; }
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
      .section-title, .item-label { color:#f4f4f5 !important; }
      .item-meta { color:#9ca3af !important; }
      .section-rule { border-color:#26292b !important; }
      .intro { background-color:#1d2021 !important; color:#d4d4d8 !important; }
      .body-text { color:#d4d4d8 !important; }
      .code-box { background-color:#1d2021 !important; border-color:#3a3f42 !important; color:#f4f4f5 !important; }
    }
    [data-ogsc] .body-bg { background-color:#0b0c0d !important; }
    [data-ogsc] .card { background-color:#151718 !important; border-color:#26292b !important; }
    [data-ogsc] .headline, [data-ogsc] .sender-name, [data-ogsc] .detail-value { color:#f4f4f5 !important; }
    [data-ogsc] .muted, [data-ogsc] .detail-label { color:#9ca3af !important; }
    [data-ogsc] .quote { background-color:#1d2021 !important; color:#d4d4d8 !important; }
    [data-ogsc] .footer { background-color:#101112 !important; border-color:#26292b !important; color:#8b9096 !important; }
    [data-ogsc] .section-title, [data-ogsc] .item-label { color:#f4f4f5 !important; }
    [data-ogsc] .item-meta { color:#9ca3af !important; }
    [data-ogsc] .intro { background-color:#1d2021 !important; color:#d4d4d8 !important; }
    [data-ogsc] .body-text { color:#d4d4d8 !important; }
    [data-ogsc] .code-box { background-color:#1d2021 !important; border-color:#3a3f42 !important; color:#f4f4f5 !important; }
    [data-ogsc] .section-rule { border-color:#26292b !important; }
    [data-ogsc] .link-fallback { color:#8b9096 !important; }`;

/**
 * Racine absolue de l'application, servant les liens et la bannière.
 * APP_URL n'est pas toujours défini ; FRONTEND_URL l'est côté déploiement.
 * Slash final retiré : les routes stockées commencent déjà par '/'.
 */
export function appDomain(): string {
    return (process.env.APP_URL || process.env.FRONTEND_URL || 'http://localhost:5173').replace(/\/+$/, '');
}

export interface ShellOptions {
    /** Titre de l'onglet et objet repris dans <title>. */
    subject: string;
    /** Libellé en capitales à droite de la bannière. */
    eyebrow: string;
    /** Texte de prévisualisation en boîte de réception. */
    preview: string;
    /** Contenu des lignes <tr> de la carte. */
    body: string;
    /** Pied de page, déjà échappé. */
    footer: string;
}

/**
 * Assemble la page complète autour d'un corps déjà rendu en lignes de tableau.
 */
export function renderShell(opts: ShellOptions): string {
    return `<!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.0 Transitional//EN" "http://www.w3.org/TR/xhtml1/DTD/xhtml1-transitional.dtd">
<html xmlns="http://www.w3.org/1999/xhtml" lang="fr">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta http-equiv="X-UA-Compatible" content="IE=edge" />
  <meta name="color-scheme" content="light dark" />
  <meta name="supported-color-schemes" content="light dark" />
  <title>${escapeHtml(opts.subject)}</title>
  <!--[if mso]>
  <noscript><xml><o:OfficeDocumentSettings><o:PixelsPerInch>96</o:PixelsPerInch></o:OfficeDocumentSettings></xml></noscript>
  <![endif]-->
  <style>
${EMAIL_STYLE}
  </style>
</head>
<body class="body-bg" style="margin:0;padding:0;width:100%;background-color:#f1f3f4;">
  ${preheader(opts.preview)}
  <table role="presentation" class="body-bg" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:#f1f3f4;">
    <tr>
      <td align="center" style="padding:32px 12px;">
        <table role="presentation" class="card" width="600" cellpadding="0" cellspacing="0" border="0"
          style="width:600px;max-width:600px;background-color:#ffffff;border:1px solid #e6e8ea;border-radius:14px;overflow:hidden;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;">

          <tr>
            <td bgcolor="${BRAND_DEEP}" style="padding:18px 32px;background-color:${BRAND_DEEP};">
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
                <tr>
                  <td>
                    <!-- La bannière est blanche : d'où le bandeau sombre, qui la
                         rend lisible en clair comme en sombre sans dépendre d'un
                         échange d'image que peu de clients savent faire. Le texte
                         de repli couvre les images bloquées par défaut. -->
                    <img src="${safeUrl(`${appDomain()}/banner.png`)}" alt="Synco"
                      width="112" height="36"
                      style="display:block;width:112px;height:36px;border:0;outline:none;text-decoration:none;font-size:19px;line-height:36px;font-weight:700;letter-spacing:-0.3px;color:#ffffff;" />
                  </td>
                  <td align="right" style="font-size:11px;line-height:16px;font-weight:700;letter-spacing:0.1em;text-transform:uppercase;color:#8fd9bd;">
                    ${escapeHtml(opts.eyebrow)}
                  </td>
                </tr>
              </table>
            </td>
          </tr>

${opts.body}

          <tr>
            <td class="footer" style="padding:20px 32px;background-color:#fafafa;border-top:1px solid #eceef0;font-size:12px;line-height:19px;color:#8b9096;">
              ${opts.footer}
            </td>
          </tr>

        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;
}
