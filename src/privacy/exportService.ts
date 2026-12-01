import type { Db } from '@/services/aiRuntime/conversationDeps.js';
import { DAY_MS } from './purgeEngine.js';
import { buildExportReadyEmail } from './privacyEmails.js';
import type { PrivacyMessenger } from './privacyMessenger.js';
import { collectExport } from './subjectData.js';

/**
 * Export des données d'une personne (R4, C2 §9, art. 15 et 20) : asynchrone, livré À LA PERSONNE
 * dans son app (jamais à un admin), prévenue par un e-mail `buildEmail()` sans pièce jointe.
 *
 * - Le serveur exporte ce qu'il détient : champs S en clair (ce sont ses données, lisibles par Synco),
 *   champs E tels que stockés (chiffrés, avec leurs métadonnées) : Synco n'a pas les clés.
 * - Seulement les lignes de la personne (`subjectData.ts`) ; pas les messages des autres.
 * - Archive : un JSON `{ files: { 'LISEZMOI.txt', 'data/<type>.json' } }` gardé dans `PrivacyExport.archive`
 *   (champ chiffré au repos), effacé 7 jours après la création ou 24 h après le téléchargement.
 * - Écart à C2 §9 : pas de `StoredFile` ni de manifeste de tickets CDN, les fichiers chiffrés sont
 *   listés (métadonnées) mais pas recopiés ; leur téléchargement passe par l'app.
 */

export const EXPORT_TTL_DAYS = 7;
/** Effacement d'un export après son téléchargement (catalogue `privacy.exports`, suppression anticipée). */
export const EXPORT_AFTER_DOWNLOAD_MS = 24 * 60 * 60 * 1000;
export const EXPORT_PENDING_LIMIT = 1;
export const EXPORTS_PER_DAY = 3;
export const EXPORT_MAX_BYTES = 40 * 1024 * 1024;
const STALE_PENDING_MS = 2 * 60_000;

export type ExportErrorCode = 'already_running' | 'too_many' | 'not_found' | 'expired';

export class ExportRefused extends Error {
    constructor(readonly code: ExportErrorCode) {
        super(code);
        this.name = 'ExportRefused';
    }
}

export interface ExportDeps {
    db: Db;
    now(): Date;
    messenger: PrivacyMessenger;
}

export const README_TEXT = [
    'Export de vos données Synco',
    '',
    'Ce fichier contient ce que les serveurs Synco détiennent à votre sujet, un fichier JSON par type de donnée (dossier data/).',
    '',
    'Deux sortes de champs :',
    '- Champs lisibles : vos informations, que Synco peut lire (profil, réglages, dates, identifiants). Ils sont en clair.',
    '- Champs chiffrés de bout en bout (messages, contenus, clés) : ils sont exportés TELS QUE SYNCO LES DÉTIENT, donc chiffrés.',
    '  Synco n’a pas les clés pour les lire. Seuls vos appareils peuvent les déchiffrer.',
    '',
    'Les fichiers que vous avez déposés ne sont pas recopiés : leurs métadonnées figurent dans l’export, leur contenu reste téléchargeable depuis l’application.',
    'Seules vos propres lignes sont exportées : les messages d’autres personnes n’en font pas partie.',
    'Si une liste est tronquée (« truncated »), elle dépasse la limite de l’export : écrivez-nous pour obtenir la suite.',
    '',
    'Cet export est disponible 7 jours, puis effacé.',
].join('\n');

export interface ExportArchive {
    format: 'synco-export-v1';
    generatedAt: string;
    truncated: boolean;
    files: Record<string, unknown>;
}

export async function buildArchive(db: Db, userId: string, now: Date): Promise<ExportArchive> {
    const collection = await collectExport(db, userId);
    const files: Record<string, unknown> = { 'LISEZMOI.txt': README_TEXT };
    for (const type of collection.types) files[`data/${type.dataTypeId}.json`] = type;
    return { format: 'synco-export-v1', generatedAt: now.toISOString(), truncated: collection.truncated, files };
}

/** Crée la demande d'export (rien n'est généré ici). */
export async function startExport(deps: ExportDeps, userId: string, requestId: string | null): Promise<{ id: string }> {
    const { db } = deps;
    const now = deps.now();
    const pending = await db.privacyExport.count({ where: { userId, status: 'PENDING' } });
    if (pending >= EXPORT_PENDING_LIMIT) throw new ExportRefused('already_running');
    // Quota personnel : seulement les exports demandés par la personne ; ceux lancés par l'équipe pour une demande n'y comptent pas.
    if (requestId === null) {
        const lastDay = await db.privacyExport.count({ where: { userId, requestId: null, createdAt: { gte: new Date(now.getTime() - DAY_MS) } } });
        if (lastDay >= EXPORTS_PER_DAY) throw new ExportRefused('too_many');
    }
    const row = await db.privacyExport.create({ data: { userId, requestId, createdAt: now } });
    return { id: row.id };
}

/** Génère l'archive d'un export en attente. Ne lève jamais : un échec devient `FAILED` avec un code. */
export async function generateExport(deps: ExportDeps, exportId: string): Promise<void> {
    const { db } = deps;
    const row = await db.privacyExport.findUnique({ where: { id: exportId } });
    if (!row || row.status !== 'PENDING') return;
    try {
        const now = deps.now();
        const archive = await buildArchive(db, row.userId, now);
        const text = JSON.stringify(archive);
        if (Buffer.byteLength(text) > EXPORT_MAX_BYTES) {
            await db.privacyExport.updateMany({ where: { id: exportId, status: 'PENDING' }, data: { status: 'FAILED', errorCode: 'too_large' } });
            return;
        }
        const done = await db.privacyExport.updateMany({
            where: { id: exportId, status: 'PENDING' },
            data: { status: 'READY', archive: text, sizeBytes: Buffer.byteLength(text), readyAt: now },
        });
        if (done.count !== 1) return;
        const expiresAt = new Date(row.createdAt.getTime() + EXPORT_TTL_DAYS * DAY_MS);
        try {
            await deps.messenger.notify(row.userId, 'Votre export est prêt', 'Vous pouvez le télécharger depuis Mes données.', { kind: 'privacy_export', export: exportId });
        } catch {
            // L'e-mail et la page « Mes données » suffisent.
        }
        const user = await db.user.findUnique({ where: { id: row.userId }, select: { email: true } });
        if (user?.email) await deps.messenger.email(user.email, buildExportReadyEmail({ expiresAt }));
    } catch (error) {
        const code = typeof error === 'object' && error !== null && typeof (error as { code?: unknown }).code === 'string' && /^[A-Za-z0-9_.-]{1,40}$/.test((error as { code: string }).code) ? (error as { code: string }).code : 'error';
        await db.privacyExport.updateMany({ where: { id: exportId, status: 'PENDING' }, data: { status: 'FAILED', errorCode: code } });
    }
}

/** Reprend les exports restés en attente (redémarrage de l'API pendant la génération). */
export async function resumePendingExports(deps: ExportDeps): Promise<number> {
    const stale = await deps.db.privacyExport.findMany({
        where: { status: 'PENDING', createdAt: { lt: new Date(deps.now().getTime() - STALE_PENDING_MS) } },
        orderBy: { createdAt: 'asc' },
        take: 5,
        select: { id: true },
    });
    for (const { id } of stale) await generateExport(deps, id);
    return stale.length;
}

export interface ExportView {
    id: string;
    status: 'PENDING' | 'READY' | 'FAILED';
    createdAt: string;
    expiresAt: string;
    sizeBytes: number | null;
    errorCode: string | null;
}

/** Un export de plus de 7 jours, ou téléchargé il y a plus de 24 h, n'est plus servi, même si la purge a du retard (PC124). */
export function isExpired(row: { createdAt: Date; downloadedAt: Date | null }, now: Date): boolean {
    if (now.getTime() - row.createdAt.getTime() >= EXPORT_TTL_DAYS * DAY_MS) return true;
    return row.downloadedAt !== null && now.getTime() - row.downloadedAt.getTime() >= EXPORT_AFTER_DOWNLOAD_MS;
}

/** Un export n'est lisible que par son propriétaire ; pour tout autre, « introuvable ». */
export async function getExport(db: Db, userId: string, exportId: string, options: { download: boolean }, now: Date): Promise<{ view: ExportView; archive: string | null }> {
    const row = await db.privacyExport.findUnique({ where: { id: exportId } });
    if (!row || row.userId !== userId) throw new ExportRefused('not_found');
    if (isExpired(row, now)) throw new ExportRefused('expired');
    const view: ExportView = {
        id: row.id,
        status: row.status,
        createdAt: row.createdAt.toISOString(),
        expiresAt: new Date(row.createdAt.getTime() + EXPORT_TTL_DAYS * DAY_MS).toISOString(),
        sizeBytes: row.sizeBytes,
        errorCode: row.errorCode,
    };
    if (!options.download || row.status !== 'READY' || row.archive === null) return { view, archive: null };
    if (row.downloadedAt === null) await db.privacyExport.updateMany({ where: { id: row.id, downloadedAt: null }, data: { downloadedAt: now } });
    return { view, archive: row.archive };
}

export async function listOwnExports(db: Db, userId: string, now: Date): Promise<ExportView[]> {
    const rows = await db.privacyExport.findMany({ where: { userId }, orderBy: { createdAt: 'desc' }, take: 10, select: { id: true, status: true, createdAt: true, downloadedAt: true, sizeBytes: true, errorCode: true } });
    return rows.filter((row) => !isExpired(row, now)).map((row) => ({
        id: row.id,
        status: row.status,
        createdAt: row.createdAt.toISOString(),
        expiresAt: new Date(row.createdAt.getTime() + EXPORT_TTL_DAYS * DAY_MS).toISOString(),
        sizeBytes: row.sizeBytes,
        errorCode: row.errorCode,
    }));
}
