/**
 * Mise en forme d'un rapport d'activité en e-mail.
 *
 * Les collecteurs rendent des données neutres ; c'est ici qu'elles prennent la
 * forme choisie par l'utilisateur (`displayMode`), sous l'intitulé qu'il a
 * éventuellement écrit lui-même. Intitulés personnalisés et texte
 * d'introduction sont des saisies libres : ils passent tous par escapeHtml().
 *
 * Chaque élément est rendu comme une carte — bloc de gauche, titre, puces —
 * plutôt qu'en ligne de liste : c'est ce qui rend un rapport de quinze
 * éléments parcourable d'un regard au lieu d'être un pavé.
 */

import type { ActivityReportDisplayMode, ActivityReportSectionType } from '@prisma/client';
import { BRAND, TONES, escapeHtml, safeUrl, ctaButton, renderShell, type Tone } from '../emailLayout.js';
import { SECTION_LABEL, type SectionItem, type SectionResult } from './types.js';

export interface RenderSection {
    type: ActivityReportSectionType;
    title: string;
    displayMode: ActivityReportDisplayMode;
    result: SectionResult;
}

export interface RenderReportInput {
    reportName: string;
    /** Texte libre placé en tête, tel que saisi par l'utilisateur. */
    introText?: string | null;
    /** Nom de l'organisation, ou de l'espace quand le rapport est restreint. */
    scopeLabel: string;
    periodLabel: string;
    sections: RenderSection[];
    /** Racine absolue de l'application, sans slash final. */
    appDomain: string;
    /** Lien du bouton principal. */
    ctaLink: string;
}

export interface RenderedReport {
    subject: string;
    html: string;
    text: string;
}

const INK = '#141b22';
const INK_SOFT = '#5b6472';
const RULE = '#e9ecef';

function absolute(appDomain: string, route?: string): string | undefined {
    if (!route) return undefined;
    return `${appDomain}${route.startsWith('/') ? route : `/${route}`}`;
}

function tone(t?: Tone) {
    return TONES[t ?? 'default'];
}

/** Pastille colorée : échéance, liste, statut. */
function renderBadges(item: SectionItem): string {
    if (!item.badges || item.badges.length === 0) return '';

    const chips = item.badges.map(badge => {
        const c = tone(badge.tone);
        return `<span style="display:inline-block;margin:0 6px 0 0;padding:2px 8px;border-radius:6px;background-color:${c.bg};color:${c.fg};font-size:12px;line-height:18px;font-weight:600;white-space:nowrap;">${escapeHtml(badge.text)}</span>`;
    }).join('');

    return `<div style="padding-top:5px;">${chips}</div>`;
}

/**
 * Bloc de gauche. Rendu en <table> et non en flex — Outlook utilise le moteur
 * de Word, qui n'en connaît rien.
 */
function renderLeading(item: SectionItem): string {
    if (!item.leading) return '';
    const c = tone(item.leading.tone);

    if (item.leading.kind === 'date') {
        return `
              <td width="46" valign="top" style="width:46px;padding:0 12px 0 0;">
                <table role="presentation" width="46" cellpadding="0" cellspacing="0" border="0" style="width:46px;border-radius:8px;background-color:${c.bg};">
                  <tr><td align="center" style="padding:5px 0 0 0;font-size:17px;line-height:20px;font-weight:700;color:${c.fg};">${escapeHtml(item.leading.primary)}</td></tr>
                  <tr><td align="center" style="padding:0 0 5px 0;font-size:10px;line-height:14px;font-weight:700;letter-spacing:0.06em;text-transform:uppercase;color:${c.fg};">${escapeHtml(item.leading.secondary ?? '')}</td></tr>
                </table>
              </td>`;
    }

    // token / initials : une pastille carrée de trois ou quatre caractères.
    return `
              <td width="42" valign="top" style="width:42px;padding:0 12px 0 0;">
                <table role="presentation" width="42" cellpadding="0" cellspacing="0" border="0" style="width:42px;height:42px;border-radius:8px;background-color:${c.bg};">
                  <tr><td align="center" height="42" style="height:42px;font-size:11px;line-height:14px;font-weight:700;letter-spacing:0.04em;color:${c.fg};">${escapeHtml(item.leading.primary)}</td></tr>
                </table>
              </td>`;
}

/** Une carte par élément : liseré, bloc de gauche, titre, puces. */
function renderCard(item: SectionItem, appDomain: string): string {
    const href = absolute(appDomain, item.route);
    const accent = tone(item.accent);

    const title = href
        ? `<a href="${safeUrl(href)}" style="color:${INK};text-decoration:none;">${escapeHtml(item.label)}</a>`
        : escapeHtml(item.label);

    return `
      <tr>
        <td style="padding:0 0 8px 0;">
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:#f8f9fa;border-radius:10px;">
            <tr>
              <td width="3" style="width:3px;background-color:${accent.solid};border-radius:10px 0 0 10px;font-size:0;line-height:0;">&nbsp;</td>
              <td style="padding:12px 14px;">
                <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
                  <tr>
${renderLeading(item)}
                    <td valign="top">
                      <div class="item-label" style="font-size:15px;line-height:21px;font-weight:600;color:${INK};">${title}</div>
                      ${item.meta && (!item.badges || item.badges.length === 0)
                          ? `<div class="item-meta" style="padding-top:3px;font-size:13px;line-height:18px;color:${INK_SOFT};">${escapeHtml(item.meta)}</div>`
                          : ''}
                      ${renderBadges(item)}
                    </td>
                  </tr>
                </table>
              </td>
            </tr>
          </table>
        </td>
      </tr>`;
}

function renderDetailed(section: RenderSection, appDomain: string): string {
    const rows = section.result.items.map(item => renderCard(item, appDomain)).join('');
    return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">${rows}</table>`;
}

/** Liste compacte : une ligne par élément, puce colorée en tête. */
function renderCompact(section: RenderSection, appDomain: string): string {
    const rows = section.result.items.map(item => {
        const href = absolute(appDomain, item.route);
        const c = tone(item.accent);
        const label = href
            ? `<a href="${safeUrl(href)}" style="color:${INK};text-decoration:none;">${escapeHtml(item.label)}</a>`
            : escapeHtml(item.label);
        const trailing = item.badges?.[0]?.text ?? item.meta;

        return `
          <tr>
            <td width="14" valign="top" style="width:14px;padding:5px 0 5px 0;font-size:0;line-height:0;">
              <table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr>
                <td width="6" height="6" style="width:6px;height:6px;border-radius:3px;background-color:${c.solid};font-size:0;line-height:0;">&nbsp;</td>
              </tr></table>
            </td>
            <td class="item-label" style="padding:1px 8px 7px 0;font-size:14px;line-height:20px;color:${INK};">${label}</td>
            <td align="right" valign="top" class="item-meta" style="padding:1px 0 7px 0;font-size:12px;line-height:20px;color:${INK_SOFT};white-space:nowrap;">
              ${trailing ? escapeHtml(trailing) : ''}
            </td>
          </tr>`;
    }).join('');

    return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">${rows}</table>`;
}

/** Compteur seul : le chiffre, ou les décomptes fournis par le collecteur. */
function renderCountOnly(section: RenderSection): string {
    if (section.result.counts.length > 0) {
        const rows = section.result.counts.map(c => `
          <tr>
            <td class="item-label" style="padding:7px 0;border-bottom:1px solid ${RULE};font-size:14px;line-height:20px;color:${INK};">
              ${escapeHtml(c.label)}
            </td>
            <td align="right" class="item-label" style="padding:7px 0;border-bottom:1px solid ${RULE};font-size:15px;line-height:20px;font-weight:700;color:${INK};">
              ${c.value}
            </td>
          </tr>`).join('');
        return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">${rows}</table>`;
    }

    return `
      <table role="presentation" cellpadding="0" cellspacing="0" border="0" style="background-color:#f8f9fa;border-radius:10px;">
        <tr>
          <td style="padding:14px 18px;">
            <span style="font-size:24px;line-height:28px;font-weight:700;color:${INK};">${section.result.total}</span>
            <span class="item-meta" style="font-size:14px;line-height:28px;color:${INK_SOFT};">
              &nbsp;${section.result.total > 1 ? 'éléments' : 'élément'}
            </span>
          </td>
        </tr>
      </table>`;
}

function renderSection(section: RenderSection, appDomain: string): string {
    const { result, displayMode } = section;

    let content: string;
    if (result.total === 0) {
        content = `<div class="item-meta" style="padding:10px 0;font-size:14px;line-height:20px;color:#9aa3ad;">Rien à signaler.</div>`;
    } else if (displayMode === 'COUNT_ONLY') {
        content = renderCountOnly(section);
    } else if (displayMode === 'COMPACT') {
        content = renderCompact(section, appDomain);
    } else {
        content = renderDetailed(section, appDomain);
    }

    // `total` est compté avant l'application de la limite : c'est ce qui permet
    // d'écrire « et 7 autres » plutôt que de tronquer silencieusement.
    const hidden = result.total - result.items.length;
    const more = hidden > 0 && displayMode !== 'COUNT_ONLY'
        ? `<div class="item-meta" style="padding-top:2px;font-size:13px;line-height:18px;color:#9aa3ad;">et ${hidden} autre${hidden > 1 ? 's' : ''}</div>`
        : '';

    return `
          <tr>
            <td class="pad-x" style="padding:0 32px 10px 32px;">
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
                <tr>
                  <td class="section-title" style="padding:0 0 8px 0;border-bottom:1px solid ${RULE};font-size:15px;line-height:20px;font-weight:700;letter-spacing:-0.2px;color:${INK};">
                    ${escapeHtml(section.title)}
                  </td>
                  <td align="right" class="item-meta" style="padding:0 0 8px 0;border-bottom:1px solid ${RULE};font-size:13px;line-height:20px;font-weight:600;color:${INK_SOFT};">
                    ${result.total}
                  </td>
                </tr>
              </table>
            </td>
          </tr>
          <tr>
            <td class="pad-x" style="padding:12px 32px 22px 32px;">
              ${content}
              ${more}
            </td>
          </tr>`;
}

/**
 * Bandeau de tête : un compteur par section non vide. C'est ce qui permet de
 * savoir en une seconde si l'e-mail mérite d'être ouvert plus avant.
 */
function renderSummary(sections: RenderSection[]): string {
    const filled = sections.filter(s => s.result.total > 0);
    if (filled.length < 2) return '';

    const cells = filled.slice(0, 4).map(s => `
                  <td align="center" style="padding:0 6px;">
                    <div style="font-size:20px;line-height:24px;font-weight:700;color:${INK};">${s.result.total}</div>
                    <div class="item-meta" style="padding-top:1px;font-size:11px;line-height:15px;color:${INK_SOFT};">${escapeHtml(s.title)}</div>
                  </td>`).join('');

    return `
          <tr>
            <td class="pad-x" style="padding:0 32px 24px 32px;">
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:#f8f9fa;border-radius:10px;">
                <tr><td style="padding:14px 8px;">
                  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr>${cells}</tr></table>
                </td></tr>
              </table>
            </td>
          </tr>`;
}

export function renderReport(input: RenderReportInput): RenderedReport {
    const visible = input.sections;

    const intro = input.introText?.trim()
        ? `
          <tr>
            <td class="pad-x" style="padding:0 32px 22px 32px;">
              <div class="intro" style="padding:14px 16px;background-color:#f1f8f5;border-left:3px solid ${BRAND};border-radius:0 8px 8px 0;font-size:14px;line-height:21px;color:#3f4b54;">
                ${escapeHtml(input.introText.trim()).replace(/\r?\n/g, '<br />')}
              </div>
            </td>
          </tr>`
        : '';

    const headline = `
          <tr>
            <td class="pad-x headline" style="padding:28px 32px 4px 32px;font-size:22px;line-height:29px;font-weight:700;letter-spacing:-0.4px;color:${INK};">
              ${escapeHtml(input.reportName)}
            </td>
          </tr>
          <tr>
            <td class="pad-x muted" style="padding:0 32px 22px 32px;font-size:13px;line-height:19px;color:${INK_SOFT};">
              ${escapeHtml(input.scopeLabel)} &middot; ${escapeHtml(input.periodLabel)}
            </td>
          </tr>`;

    const body = headline
        + intro
        + renderSummary(visible)
        + visible.map(s => renderSection(s, input.appDomain)).join('')
        + `
          <tr>
            <td class="pad-x" style="padding:2px 32px 30px 32px;">
              ${ctaButton(input.ctaLink, 'Ouvrir Synco')}
            </td>
          </tr>`;

    const totalItems = visible.reduce((sum, s) => sum + s.result.total, 0);
    const preview = visible
        .filter(s => s.result.total > 0)
        .map(s => `${s.result.total} ${s.title.toLowerCase()}`)
        .slice(0, 3)
        .join(' · ') || 'Rien de neuf sur votre périmètre.';

    const html = renderShell({
        subject: input.reportName,
        eyebrow: "Rapport d'activité",
        preview,
        body,
        footer: `Vous recevez cet e-mail parce que vous avez créé le rapport «&nbsp;${escapeHtml(input.reportName)}&nbsp;». `
            + 'Vous pouvez le modifier ou le suspendre dans <strong>Paramètres &rsaquo; Rapports</strong>.',
    });

    const textLines: string[] = [
        input.reportName,
        `${input.scopeLabel} · ${input.periodLabel}`,
        '',
    ];

    if (input.introText?.trim()) textLines.push(input.introText.trim(), '');

    for (const section of visible) {
        textLines.push(`## ${section.title} (${section.result.total})`);
        if (section.result.total === 0) {
            textLines.push('Rien à signaler.');
        } else if (section.displayMode === 'COUNT_ONLY' && section.result.counts.length > 0) {
            textLines.push(...section.result.counts.map(c => `- ${c.label} : ${c.value}`));
        } else {
            textLines.push(...section.result.items.map(item => {
                // En texte brut, les puces remplacent le `meta` quand il y en a.
                const detail = item.badges?.length
                    ? item.badges.map(b => b.text).join(', ')
                    : item.meta;
                return `- ${item.label}${detail ? ` (${detail})` : ''}`;
            }));
            const hidden = section.result.total - section.result.items.length;
            if (hidden > 0) textLines.push(`- et ${hidden} autre${hidden > 1 ? 's' : ''}`);
        }
        textLines.push('');
    }

    textLines.push(
        `Ouvrir Synco : ${input.ctaLink}`,
        '',
        '—',
        `Rapport « ${input.reportName} » — modifiable dans Paramètres > Rapports.`,
    );

    return {
        subject: totalItems > 0 ? `${input.reportName} — ${totalItems} nouveauté${totalItems > 1 ? 's' : ''}` : input.reportName,
        html,
        text: textLines.join('\n'),
    };
}

export { SECTION_LABEL };
