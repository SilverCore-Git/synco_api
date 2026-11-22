import { DATA_CATALOG, THEMES } from './catalog.js';
import type { DataTheme, DataType, LegalBasis, Processor, PurgeStatus } from './catalogTypes.js';
import { PROCESSORS } from './processors.js';

/**
 * Parties « catalogue » de la page RGPD publique (conception C2_page_rgpd_site.md), générées par
 * `bun run privacy:page`. Le reste de la page est rédigé à la main.
 *
 * Fonctions pures : aucun accès à la base, aucun contenu, seulement le catalogue.
 */

export const TO_VALIDATE = '[À VALIDER PAR UN JURISTE]';

/** Lignes d'ouverture des blocs générés, telles qu'écrites dans le brouillon de la page. */
export const DATA_BLOCK_START = '<!-- GÉNÉRÉ depuis le catalogue';
export const PROCESSORS_BLOCK_START = '<!-- GÉNÉRÉ depuis le champ `processors` du catalogue';
export const BLOCK_END = '<!-- FIN GÉNÉRÉ -->';

/** Base légale PROPOSÉE, en français simple ; toujours suivie de la marque tant que non relue. */
const LEGAL_BASIS_LABEL: Readonly<Record<LegalBasis, string>> = {
    contract: 'Fournir le service que vous utilisez',
    legitimate_interest: 'Intérêt légitime',
    consent: 'Votre choix (consentement)',
    legal_obligation: 'Obligation légale',
};

const THEME_ORDER: readonly DataTheme[] = ['account', 'org', 'content', 'notifications', 'ai', 'support', 'outside'];

function cell(text: string): string {
    return text.replace(/\|/g, '\\|').replace(/\s*\n\s*/g, ' ').trim();
}

function row(cells: readonly string[]): string {
    return `| ${cells.map(cell).join(' | ')} |`;
}

export function legalBasisText(entry: Pick<DataType, 'legalBasis' | 'legalReviewed'>): string {
    const label = LEGAL_BASIS_LABEL[entry.legalBasis];
    return entry.legalReviewed ? label : `${label} ${TO_VALIDATE}`;
}

/**
 * États où la suppression automatique n'existe pas encore (ou ne tourne pas) : la durée n'est
 * qu'une CIBLE, jamais présentée comme acquise (PC50 : transparence, on ne cache pas le type).
 */
const PENDING_PURGE: ReadonlySet<PurgeStatus> = new Set<PurgeStatus>(['missing', 'not_scheduled', 'planned']);

export const PENDING_PURGE_MENTION = 'suppression automatique en cours de mise en place';

/** Phrase de durée publiée : un fait si la purge tourne, une durée prévue sinon. */
export function retentionText(entry: Pick<DataType, 'purgeStatus' | 'retention'>): string {
    const { summary } = entry.retention;
    if (!PENDING_PURGE.has(entry.purgeStatus)) return summary;
    return `Durée prévue : ${summary.charAt(0).toLowerCase()}${summary.slice(1)} (${PENDING_PURGE_MENTION})`;
}

/** Types montrés au public : tous ceux qui contiennent une donnée personnelle. */
export function publicDataTypes(catalog: readonly DataType[] = DATA_CATALOG): DataType[] {
    return catalog.filter((entry) => entry.personal !== 'none');
}

/** Tableau « Les données que nous traitons », un sous-titre par thème. */
export function renderDataSection(catalog: readonly DataType[] = DATA_CATALOG): string {
    const types = publicDataTypes(catalog);
    const parts: string[] = [];
    for (const theme of THEME_ORDER) {
        const inTheme = types.filter((entry) => entry.theme === theme);
        if (inTheme.length === 0) continue;
        parts.push(
            [
                `### ${THEMES[theme]}`,
                '',
                row(['Donnée', 'Pourquoi', 'Base légale', 'Combien de temps']),
                '|---|---|---|---|',
                ...inTheme.map((entry) => row([entry.label, entry.purpose, legalBasisText(entry), retentionText(entry)])),
            ].join('\n'),
        );
    }
    return parts.join('\n\n');
}

/** Prestataires publics effectivement utilisés par au moins un type, dans l'ordre du registre. */
export function publicProcessors(catalog: readonly DataType[] = DATA_CATALOG): Processor[] {
    const used = new Set(catalog.flatMap((entry) => entry.processors));
    return Object.values(PROCESSORS).filter((processor) => processor.publicListed && used.has(processor.id));
}

/** Tableau « Avec qui nous partageons ». */
export function renderProcessorsSection(catalog: readonly DataType[] = DATA_CATALOG): string {
    return [
        row(['Prestataire', 'Pour quoi', "Ce qu'il reçoit", 'Localisation et garanties']),
        '|---|---|---|---|',
        ...publicProcessors(catalog).map((processor) => row([processor.name, processor.purpose, processor.receives, processor.location])),
    ].join('\n');
}

export class PageMarkerError extends Error {}

/** Marques internes : « [À VÉRIFIER …] », « [À VALIDER PAR UN JURISTE] », « [À VALIDER : …] ». */
const INTERNAL_MARK = /\[À (?:VÉRIFIER|VALIDER)[^\]]*\]/g;

/**
 * Marques internes restant dans un texte destiné au public, sans doublon, dans l'ordre d'apparition.
 * Un texte publié n'en contient aucune : seul un brouillon (`--draft`) les garde visibles.
 */
export function findInternalMarks(text: string): string[] {
    return [...new Set(text.match(INTERNAL_MARK) ?? [])];
}

/**
 * Remplace le contenu d'un bloc généré (entre la ligne qui commence par `startPrefix` et la ligne
 * `BLOCK_END` suivante). La ligne d'ouverture est gardée telle quelle.
 */
function replaceBlock(page: string, startPrefix: string, body: string): string {
    const lines = page.split('\n');
    const start = lines.findIndex((line) => line.trimStart().startsWith(startPrefix));
    if (start < 0) throw new PageMarkerError(`marqueur introuvable : ${startPrefix}`);
    const endOffset = lines.slice(start + 1).findIndex((line) => line.trim() === BLOCK_END);
    if (endOffset < 0) throw new PageMarkerError(`${BLOCK_END} introuvable après : ${startPrefix}`);
    const end = start + 1 + endOffset;
    return [...lines.slice(0, start + 1), '', body, '', ...lines.slice(end)].join('\n');
}

/** Met à jour les deux blocs générés d'une page existante ; le texte rédigé à la main est intact. */
export function applyToPage(page: string, catalog: readonly DataType[] = DATA_CATALOG): string {
    const withData = replaceBlock(page, DATA_BLOCK_START, renderDataSection(catalog));
    return replaceBlock(withData, PROCESSORS_BLOCK_START, renderProcessorsSection(catalog));
}

/** Les deux blocs seuls, avec leurs marqueurs, à coller dans la page. */
export function renderStandalone(catalog: readonly DataType[] = DATA_CATALOG): string {
    return [
        '## Les données que nous traitons',
        '',
        `${DATA_BLOCK_START} : une ligne par type, groupés par thème. Ne pas modifier à la main. -->`,
        '',
        renderDataSection(catalog),
        '',
        BLOCK_END,
        '',
        '## Avec qui nous partageons',
        '',
        `${PROCESSORS_BLOCK_START}. Ne pas modifier à la main. -->`,
        '',
        renderProcessorsSection(catalog),
        '',
        BLOCK_END,
        '',
    ].join('\n');
}
