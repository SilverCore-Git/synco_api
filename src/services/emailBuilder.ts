/**
 * Constructeur d'e-mails Synco par blocs.
 *
 * Point d'entrée unique pour écrire un e-mail : l'appelant décrit le contenu
 * (titre, paragraphes, encadré, code, bouton...) et ne touche jamais au HTML.
 * Chaque bloc produit à la fois son HTML et sa version texte, ce qui garantit
 * que les deux restent alignés, et tout texte est échappé par défaut — seul le
 * bloc `raw` accepte du HTML, explicitement.
 *
 *   const mail = buildEmail({
 *     subject: 'Synco : ...', eyebrow: 'Sécurité', title: '...',
 *     blocks: [{ type: 'paragraph', text: '...' }],
 *     cta: { label: 'Ouvrir Synco', url },
 *     footer: 'Vous recevez cet e-mail car...',
 *   });
 *   await sendEmail({ to, ...mail });
 *
 * La coque (bandeau, carte, pied, thème sombre) vient de emailLayout.ts.
 */

import {
    BRAND,
    BRAND_DARK,
    INK,
    INK_BODY,
    INK_SOFT,
    INK_FAINT,
    RULE,
    SURFACE,
    TONES,
    type Tone,
    escapeHtml,
    safeUrl,
    ctaButton,
    renderMarkdownEmail,
    renderShell,
} from './emailLayout.js';

// --- Texte enrichi -----------------------------------------------------------

/** Fragment de texte : brut (échappé), en gras, lien ou code en ligne. */
export type Inline =
    | string
    | { strong: string }
    | { link: string; label?: string }
    | { code: string };

/** Texte d'un bloc : une chaîne simple, ou une suite de fragments. */
export type Rich = string | Inline[];

function inlineHtml(part: Inline): string {
    if (typeof part === 'string') return escapeHtml(part).replace(/\r?\n/g, '<br />');
    if ('strong' in part) return `<strong>${escapeHtml(part.strong)}</strong>`;
    if ('code' in part) {
        return `<code style="padding:1px 5px;border-radius:4px;background-color:${SURFACE};font-family:'SFMono-Regular',Menlo,Consolas,monospace;font-size:0.92em;">${escapeHtml(part.code)}</code>`;
    }
    return `<a href="${safeUrl(part.link)}" style="color:${BRAND_DARK};font-weight:600;">${escapeHtml(part.label ?? part.link)}</a>`;
}

function inlineText(part: Inline): string {
    if (typeof part === 'string') return part;
    if ('strong' in part) return part.strong;
    if ('code' in part) return part.code;
    return part.label && part.label !== part.link ? `${part.label} (${part.link})` : part.link;
}

export function richHtml(value: Rich): string {
    return typeof value === 'string' ? inlineHtml(value) : value.map(inlineHtml).join('');
}

export function richText(value: Rich): string {
    return typeof value === 'string' ? value : value.map(inlineText).join('');
}

// --- Blocs -------------------------------------------------------------------

export type EmailBlock =
    /** Paragraphe de texte courant. `muted` : texte secondaire, plus petit. */
    | { type: 'paragraph'; text: Rich; muted?: boolean }
    /** Intertitre de section. */
    | { type: 'heading'; text: string }
    /** Contenu cité (message, intitulé de tâche) : liseré coloré à gauche. */
    | { type: 'quote'; text: string; tone?: Tone }
    /** Encadré d'avertissement / d'information, teinté selon `tone`. */
    | { type: 'callout'; tone?: Tone; title?: string; text?: Rich; markdown?: string }
    /** Code à recopier (code de confirmation...), en grand et espacé. */
    | { type: 'code'; value: string; caption?: string }
    /** Lignes « libellé / valeur » (date, lieu, appareil...). Les valeurs vides sont ignorées. */
    | { type: 'details'; items: Array<{ label: string; value: string | null | undefined }> }
    /** Liste à puces. */
    | { type: 'list'; items: Rich[] }
    /** Expéditeur avec avatar (initiales générées si pas de photo). */
    | { type: 'sender'; name: string; avatarUrl?: string | null; context?: string | null }
    /** Markdown saisi par un humain (motif de bannissement...), rendu de façon sûre. */
    | { type: 'markdown'; text: string }
    /** Bouton. `fallbackLink` (par défaut vrai) ajoute le lien en clair dessous. */
    | { type: 'button'; label: string; url: string; fallbackLink?: boolean }
    /** Filet de séparation. */
    | { type: 'divider' }
    /** Échappatoire : lignes <tr> déjà rendues, avec leur équivalent texte. À n'utiliser
     *  que pour un gabarit spécialisé ; le HTML n'est PAS échappé. */
    | { type: 'raw'; html: string; text: string };

/** Ligne de carte standard : marges latérales communes, espacement vertical commun. */
function row(inner: string, opts: { cls?: string; style?: string; bottom?: number } = {}): string {
    const bottom = opts.bottom ?? 20;
    const cls = ['pad-x', opts.cls].filter(Boolean).join(' ');
    return `
          <tr>
            <td class="${cls}" style="padding:0 32px ${bottom}px 32px;${opts.style ?? ''}">
              ${inner}
            </td>
          </tr>`;
}

/** Initiales (2 max) d'un nom, en majuscules : le repli d'avatar de toute l'application. */
function initialsOf(name: string): string {
    const letters = name.trim().split(/\s+/).filter(Boolean).slice(0, 2).map((word) => [...word][0]!.toUpperCase()).join('');
    return letters || 'S';
}

/**
 * Avatar de l'expéditeur. Sans photo : pastille d'initiales en HTML, rendue par le client de messagerie. Aucun
 * service d'images tiers (ui-avatars.com recevait le nom de l'expéditeur, retiré au lot R7).
 */
function avatarCell(name: string, avatarUrl?: string | null): string {
    if (avatarUrl) {
        return `<img src="${safeUrl(avatarUrl)}" width="40" height="40" alt=""
                      style="display:block;width:40px;height:40px;border-radius:20px;border:0;outline:none;text-decoration:none;" />`;
    }
    return `<div style="width:40px;height:40px;border-radius:20px;background:${BRAND};color:#ffffff;font-size:16px;line-height:40px;font-weight:600;text-align:center;">${escapeHtml(initialsOf(name))}</div>`;
}

interface Rendered { html: string; text: string }

function renderBlock(block: EmailBlock): Rendered | null {
    switch (block.type) {
        case 'paragraph': {
            const style = block.muted
                ? `font-size:13px;line-height:19px;color:${INK_SOFT};`
                : `font-size:15px;line-height:23px;color:${INK_BODY};`;
            return {
                html: row(richHtml(block.text), { cls: block.muted ? 'muted' : 'body-text', style }),
                text: richText(block.text),
            };
        }

        case 'heading':
            return {
                html: row(escapeHtml(block.text), {
                    cls: 'section-title',
                    style: `padding-top:8px;font-size:16px;line-height:22px;font-weight:700;letter-spacing:-0.2px;color:${INK};`,
                    bottom: 12,
                }),
                text: `## ${block.text}`,
            };

        case 'quote': {
            if (!block.text.trim()) return null;
            const c = TONES[block.tone ?? 'default'];
            return {
                html: row(`
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
                <tr>
                  <td class="quote" style="padding:16px 18px;background-color:${SURFACE};border-left:3px solid ${c.solid};border-radius:0 8px 8px 0;font-size:15px;line-height:23px;color:${INK_BODY};">
                    ${escapeHtml(block.text.trim()).replace(/\r?\n/g, '<br />')}
                  </td>
                </tr>
              </table>`, { bottom: 24 }),
                text: block.text.trim().split(/\r?\n/).map(l => `> ${l}`).join('\n'),
            };
        }

        case 'callout': {
            const c = TONES[block.tone ?? 'default'];
            const parts: string[] = [];
            const textParts: string[] = [];
            if (block.title) {
                parts.push(`<strong style="color:${c.fg};">${escapeHtml(block.title)}</strong>`);
                textParts.push(block.title);
            }
            if (block.text) {
                parts.push(richHtml(block.text));
                textParts.push(richText(block.text));
            }
            if (block.markdown) {
                parts.push(renderMarkdownEmail(block.markdown));
                textParts.push(block.markdown);
            }
            if (parts.length === 0) return null;
            return {
                html: row(`
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
                <tr>
                  <td class="intro" style="padding:14px 16px;background-color:${c.bg};border-left:3px solid ${c.solid};border-radius:0 8px 8px 0;font-size:14px;line-height:21px;color:${INK_BODY};">
                    ${parts.join('<br />')}
                  </td>
                </tr>
              </table>`, { bottom: 22 }),
                text: textParts.map(t => `! ${t}`).join('\n'),
            };
        }

        case 'code':
            return {
                html: row(`
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
                <tr>
                  <td align="center" class="code-box" style="padding:18px 12px;background-color:${SURFACE};border:1px dashed #d5dade;border-radius:10px;font-family:'SFMono-Regular',Menlo,Consolas,'Liberation Mono',monospace;font-size:30px;line-height:36px;font-weight:700;letter-spacing:8px;color:${INK};">
                    ${escapeHtml(block.value)}
                  </td>
                </tr>
                ${block.caption ? `<tr><td align="center" class="muted" style="padding-top:8px;font-size:13px;line-height:18px;color:${INK_SOFT};">${escapeHtml(block.caption)}</td></tr>` : ''}
              </table>`, { bottom: 24 }),
                text: `    ${block.value}${block.caption ? `\n    (${block.caption})` : ''}`,
            };

        case 'details': {
            const items = block.items.filter((i): i is { label: string; value: string } => !!i.value?.trim());
            if (items.length === 0) return null;
            const rows = items.map(({ label, value }) => `
                <tr>
                  <td class="detail-label" style="padding:0 0 4px 0;font-size:12px;line-height:16px;font-weight:600;letter-spacing:0.06em;text-transform:uppercase;color:${INK_SOFT};">
                    ${escapeHtml(label)}
                  </td>
                </tr>
                <tr>
                  <td class="detail-value" style="padding:0 0 16px 0;font-size:15px;line-height:22px;color:${INK};">
                    ${escapeHtml(value)}
                  </td>
                </tr>`).join('');
            return {
                html: row(`
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">${rows}
              </table>`, { bottom: 8 }),
                text: items.map(i => `${i.label} : ${i.value}`).join('\n'),
            };
        }

        case 'list': {
            if (block.items.length === 0) return null;
            const rows = block.items.map(item => `
                <tr>
                  <td width="18" valign="top" style="width:18px;padding:0 0 8px 0;font-size:15px;line-height:23px;color:${BRAND};">&bull;</td>
                  <td class="body-text" style="padding:0 0 8px 0;font-size:15px;line-height:23px;color:${INK_BODY};">${richHtml(item)}</td>
                </tr>`).join('');
            return {
                html: row(`
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">${rows}
              </table>`, { bottom: 14 }),
                text: block.items.map(i => `- ${richText(i)}`).join('\n'),
            };
        }

        case 'sender': {
            const name = block.name.trim();
            if (!name) return null;
            const context = block.context?.trim();
            return {
                html: row(`
              <table role="presentation" cellpadding="0" cellspacing="0" border="0">
                <tr>
                  <td width="40" style="padding-right:12px;">
                    ${avatarCell(name, block.avatarUrl)}
                  </td>
                  <td valign="middle">
                    <div class="sender-name" style="font-size:15px;line-height:20px;font-weight:600;color:${INK};">${escapeHtml(name)}</div>
                    ${context ? `<div class="muted" style="font-size:13px;line-height:18px;color:${INK_SOFT};">${escapeHtml(context)}</div>` : ''}
                  </td>
                </tr>
              </table>`),
                text: context ? `${name} — ${context}` : name,
            };
        }

        case 'markdown':
            if (!block.text.trim()) return null;
            return {
                html: row(renderMarkdownEmail(block.text), {
                    cls: 'body-text',
                    style: `font-size:15px;line-height:23px;color:${INK_BODY};`,
                }),
                text: block.text.trim(),
            };

        case 'button': {
            let html = row(ctaButton(block.url, block.label), { style: 'padding-top:4px;', bottom: 24 });
            if (block.fallbackLink !== false) {
                html += row(`Le bouton ne fonctionne pas ? Copiez ce lien : ${safeUrl(block.url)}`, {
                    cls: 'link-fallback',
                    style: `font-size:12px;line-height:18px;color:${INK_FAINT};word-break:break-all;`,
                    bottom: 24,
                });
            }
            return { html, text: `${block.label} : ${block.url}` };
        }

        case 'divider':
            return {
                html: row(`<div class="section-rule" style="border-top:1px solid ${RULE};font-size:0;line-height:0;">&nbsp;</div>`),
                text: '---',
            };

        case 'raw':
            return { html: block.html, text: block.text };
    }
}

// --- Assemblage --------------------------------------------------------------

export interface EmailSpec {
    /** Objet de l'e-mail (boîte de réception), repris dans <title>. */
    subject: string;
    /** Libellé en capitales dans le bandeau (« Sécurité », « Invitation »...). */
    eyebrow: string;
    /** Grand titre en tête de carte. */
    title?: string;
    /** Ligne discrète sous le titre (organisation, période...). */
    subtitle?: string;
    /** Texte de prévisualisation ; par défaut le titre, sinon l'objet. */
    preview?: string;
    blocks: EmailBlock[];
    /** Bouton principal, placé après les blocs avec son lien de secours. */
    cta?: { label: string; url: string };
    /** Pied de page : pourquoi la personne reçoit cet e-mail. */
    footer: Rich;
}

export interface BuiltEmail {
    subject: string;
    html: string;
    text: string;
}

export function buildEmail(spec: EmailSpec): BuiltEmail {
    const head: string[] = [];
    const text: string[] = [];

    if (spec.title) {
        head.push(`
          <tr>
            <td class="pad-x headline" style="padding:28px 32px ${spec.subtitle ? 4 : 20}px 32px;font-size:22px;line-height:29px;font-weight:700;letter-spacing:-0.4px;color:${INK};">
              ${escapeHtml(spec.title)}
            </td>
          </tr>`);
        text.push(spec.title);
    }
    if (spec.subtitle) {
        head.push(row(escapeHtml(spec.subtitle), {
            cls: 'muted',
            style: `${spec.title ? '' : 'padding-top:28px;'}font-size:13px;line-height:19px;color:${INK_SOFT};`,
            bottom: 22,
        }));
        text.push(spec.subtitle);
    }
    if (!spec.title && !spec.subtitle) {
        // Sans titre, le premier bloc ne doit pas coller au bandeau.
        head.push(`<tr><td style="padding:28px 0 0 0;font-size:0;line-height:0;">&nbsp;</td></tr>`);
    }
    if (text.length > 0) text.push('');

    const blocks = spec.cta
        ? [...spec.blocks, { type: 'button', label: spec.cta.label, url: spec.cta.url } as EmailBlock]
        : spec.blocks;

    const bodyParts: string[] = [];
    for (const block of blocks) {
        const out = renderBlock(block);
        if (!out) continue;
        bodyParts.push(out.html);
        text.push(out.text, '');
    }
    // Respiration finale avant le pied, quel que soit le dernier bloc.
    bodyParts.push(`<tr><td style="padding:0 0 8px 0;font-size:0;line-height:0;">&nbsp;</td></tr>`);

    text.push('—', richText(spec.footer));

    const html = renderShell({
        subject: spec.subject,
        eyebrow: spec.eyebrow,
        preview: spec.preview ?? spec.title ?? spec.subject,
        body: head.join('') + bodyParts.join(''),
        footer: richHtml(spec.footer),
    });

    return { subject: spec.subject, html, text: text.join('\n') };
}

/** Pied commun des alertes de sécurité du compte. */
export const SECURITY_FOOTER: Rich =
    'Vous recevez cet e-mail pour protéger votre compte Synco. Les alertes de sécurité ne peuvent pas être désactivées.';
