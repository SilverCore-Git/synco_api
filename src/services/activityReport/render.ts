/**
 * Mise en forme d'un rapport d'activité en e-mail.
 *
 * Les collecteurs rendent des données neutres ; c'est ici qu'elles prennent la
 * forme choisie par l'utilisateur (`displayMode`), sous l'intitulé qu'il a
 * éventuellement écrit lui-même. Intitulés personnalisés et texte
 * d'introduction sont des saisies libres : ils passent tous par escapeHtml().
 */

import type { ActivityReportDisplayMode, ActivityReportSectionType } from '@prisma/client';
import { BRAND, escapeHtml, safeUrl, ctaButton, renderShell } from '../emailLayout.js';
import { SECTION_LABEL, type SectionResult } from './types.js';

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

function absolute(appDomain: string, route?: string): string | undefined {
    if (!route) return undefined;
    return `${appDomain}${route.startsWith('/') ? route : `/${route}`}`;
}

/** Liste détaillée : une ligne par élément, avec sa précision et son lien. */
function renderDetailed(section: RenderSection, appDomain: string): string {
    const rows = section.result.items.map(item => {
        const href = absolute(appDomain, item.route);
        const label = href
            ? `<a href="${safeUrl(href)}" style="color:#18181b;text-decoration:none;border-bottom:1px solid ${BRAND};">${escapeHtml(item.label)}</a>`
            : escapeHtml(item.label);

        return `
          <tr>
            <td style="padding:0 0 12px 0;">
              <div class="item-label" style="font-size:15px;line-height:21px;color:#18181b;">${label}</div>
              ${item.meta ? `<div class="item-meta" style="font-size:13px;line-height:18px;color:#71717a;">${escapeHtml(item.meta)}</div>` : ''}
            </td>
          </tr>`;
    }).join('');

    return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">${rows}</table>`;
}

/** Liste compacte : des puces, sans les métadonnées ni les liens par élément. */
function renderCompact(section: RenderSection): string {
    const rows = section.result.items.map(item => `
          <tr>
            <td class="item-label" style="padding:0 0 6px 0;font-size:14px;line-height:20px;color:#3f3f46;">
              &bull;&nbsp; ${escapeHtml(item.label)}
            </td>
          </tr>`).join('');

    return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">${rows}</table>`;
}

/** Compteur seul : le chiffre, et les décomptes que le collecteur a fournis. */
function renderCountOnly(section: RenderSection): string {
    if (section.result.counts.length > 0) {
        const rows = section.result.counts.map(c => `
          <tr>
            <td class="item-label" style="padding:0 0 6px 0;font-size:14px;line-height:20px;color:#3f3f46;">
              ${escapeHtml(c.label)}
            </td>
            <td align="right" class="item-label" style="padding:0 0 6px 0;font-size:14px;line-height:20px;font-weight:700;color:#18181b;">
              ${c.value}
            </td>
          </tr>`).join('');
        return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">${rows}</table>`;
    }

    return `<div class="item-label" style="font-size:15px;line-height:21px;color:#18181b;">
      <strong>${section.result.total}</strong> ${section.result.total > 1 ? 'éléments' : 'élément'}
    </div>`;
}

function renderSection(section: RenderSection, appDomain: string): string {
    const { result, displayMode } = section;

    let content: string;
    if (result.total === 0) {
        content = `<div class="item-meta" style="font-size:14px;line-height:20px;color:#a1a1aa;">Rien à signaler.</div>`;
    } else if (displayMode === 'COUNT_ONLY') {
        content = renderCountOnly(section);
    } else if (displayMode === 'COMPACT') {
        content = renderCompact(section);
    } else {
        content = renderDetailed(section, appDomain);
    }

    // `total` est compté avant l'application de la limite : c'est ce qui permet
    // d'écrire « et 7 autres » plutôt que de tronquer silencieusement.
    const hidden = result.total - result.items.length;
    const more = hidden > 0 && displayMode !== 'COUNT_ONLY'
        ? `<div class="item-meta" style="padding-top:4px;font-size:13px;line-height:18px;color:#a1a1aa;">et ${hidden} autre${hidden > 1 ? 's' : ''}</div>`
        : '';

    const badge = result.total > 0 && displayMode !== 'COUNT_ONLY'
        ? `<span style="display:inline-block;margin-left:8px;padding:1px 8px;border-radius:10px;background-color:${BRAND};color:#ffffff;font-size:11px;line-height:17px;font-weight:700;">${result.total}</span>`
        : '';

    return `
          <tr>
            <td class="pad-x" style="padding:0 32px 8px 32px;">
              <div class="section-title" style="font-size:13px;line-height:18px;font-weight:700;letter-spacing:0.06em;text-transform:uppercase;color:#18181b;">
                ${escapeHtml(section.title)}${badge}
              </div>
            </td>
          </tr>
          <tr>
            <td class="pad-x" style="padding:0 32px 24px 32px;">
              ${content}
              ${more}
            </td>
          </tr>`;
}

export function renderReport(input: RenderReportInput): RenderedReport {
    const visible = input.sections;

    const intro = input.introText?.trim()
        ? `
          <tr>
            <td class="pad-x" style="padding:0 32px 24px 32px;">
              <div class="intro" style="padding:14px 16px;background-color:#f6f7f8;border-left:3px solid ${BRAND};border-radius:0 8px 8px 0;font-size:14px;line-height:21px;color:#3f3f46;">
                ${escapeHtml(input.introText.trim()).replace(/\r?\n/g, '<br />')}
              </div>
            </td>
          </tr>`
        : '';

    const headline = `
          <tr>
            <td class="pad-x headline" style="padding:0 32px 6px 32px;font-size:22px;line-height:30px;font-weight:700;letter-spacing:-0.4px;color:#18181b;">
              ${escapeHtml(input.reportName)}
            </td>
          </tr>
          <tr>
            <td class="pad-x muted" style="padding:0 32px 24px 32px;font-size:13px;line-height:19px;color:#71717a;">
              ${escapeHtml(input.scopeLabel)} &middot; ${escapeHtml(input.periodLabel)}
            </td>
          </tr>`;

    const body = headline
        + intro
        + visible.map(s => renderSection(s, input.appDomain)).join('')
        + `
          <tr>
            <td class="pad-x" style="padding:4px 32px 28px 32px;">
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
            textLines.push(...section.result.items.map(i => `- ${i.label}${i.meta ? ` (${i.meta})` : ''}`));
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
