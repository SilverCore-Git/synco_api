import type { Db } from '@/services/aiRuntime/conversationDeps.js';
import { subjectHash } from './subjectHash.js';

/**
 * Rejeu des effacements après une restauration de sauvegarde (R2, C2 §12) : tout compte de la base
 * restaurée dont l'empreinte figure parmi les tombstones repasse par le service d'effacement.
 * À lancer AVANT la remise en service (`bun run privacy:replay-tombstones --apply`).
 *
 * Le rapport ne contient que des empreintes, jamais d'identifiant ni d'adresse.
 */

export interface ReplayReport {
    tombstones: number;
    scannedUsers: number;
    matched: string[];
    erased: string[];
    /** Effacement refusé (ex. propriétaire d'org dans la sauvegarde) : à traiter à la main. */
    refused: Array<{ hash: string; code: string }>;
    failed: Array<{ hash: string; error: string }>;
}

const PAGE = 1000;

export async function replayTombstones(
    db: Pick<Db, 'deletedSubject' | 'user'>,
    erase: (userId: string) => Promise<void>,
    options: {
        apply: boolean;
        isRefusal?: (error: unknown) => string | null;
        /** Borne (tâche périodique) : au plus ce nombre d'effacements par passage. */
        maxErase?: number;
        /** Appelée avant chaque effacement : faux = on s'arrête (échéance, bail perdu). */
        gate?: () => Promise<boolean>;
    },
): Promise<ReplayReport> {
    const hashes = new Set<string>();
    let hashCursor: string | undefined;
    for (;;) {
        const page = await db.deletedSubject.findMany({
            ...(hashCursor ? { where: { subjectHash: { gt: hashCursor } } } : {}),
            orderBy: { subjectHash: 'asc' }, take: PAGE, select: { subjectHash: true },
        });
        for (const row of page) hashes.add(row.subjectHash);
        if (page.length < PAGE) break;
        hashCursor = page[page.length - 1]!.subjectHash;
    }

    const report: ReplayReport = { tombstones: hashes.size, scannedUsers: 0, matched: [], erased: [], refused: [], failed: [] };
    if (hashes.size === 0) return report;

    const targets: Array<{ id: string; hash: string }> = [];
    let cursor: string | undefined;
    for (;;) {
        // Fiches déjà anonymisées (`erasedAt`) écartées : elles restent en base comme auteur des
        // contenus d'organisation, l'effacement est fini. Une sauvegarde d'avant l'effacement les
        // ramène sans `erasedAt`, elles sont alors reprises.
        const page = await db.user.findMany({
            where: { erasedAt: null, ...(cursor ? { id: { gt: cursor } } : {}) },
            orderBy: { id: 'asc' }, take: PAGE, select: { id: true },
        });
        report.scannedUsers += page.length;
        for (const { id } of page) {
            const hash = subjectHash(id);
            if (hashes.has(hash)) targets.push({ id, hash });
        }
        if (page.length < PAGE) break;
        cursor = page[page.length - 1]!.id;
    }

    report.matched = targets.map((t) => t.hash);
    if (!options.apply) return report;
    let attempts = 0;
    for (const target of targets) {
        if (options.maxErase !== undefined && attempts >= options.maxErase) break;
        if (options.gate && !(await options.gate())) break;
        attempts += 1;
        try {
            await erase(target.id);
            report.erased.push(target.hash);
        } catch (error) {
            const code = options.isRefusal?.(error) ?? null;
            if (code) report.refused.push({ hash: target.hash, code });
            else report.failed.push({ hash: target.hash, error: error instanceof Error ? error.name : 'erreur' });
        }
    }
    return report;
}
