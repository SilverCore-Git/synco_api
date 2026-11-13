import { bucketKeyFn, bucketKeys, inRange, previousPeriod, type StatsPeriod } from './period.js';
import type { FileFamily, FileStatsResponse } from './types.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const DORMANT_AFTER_DAYS = 180;
const LIST_LIMIT = 8;

export interface FileRow {
    id: string;
    name: string;
    mimeType: string;
    size: number;
    ownerId: string;
    folderId: string | null;
    messageId: string | null;
    dmMessageId: string | null;
    taskId: string | null;
    spaceId: string | null;
    createdAt: Date;
    updatedAt: Date;
}

export interface FolderRow {
    id: string;
    name: string;
    color: string | null;
    parentId: string | null;
}

export interface FileTaskRow {
    id: string;
    tagIds: string[];
    /** Pièces jointes et fichiers liés. */
    fileIds: string[];
}

export interface FileStatsInput {
    period: StatsPeriod;
    now: Date;
    files: FileRow[];
    folders: FolderRow[];
    tasks: FileTaskRow[];
    memberIds: string[];
    quota: { orgUsed: number; orgMax: number } | null;
    /** Ventiler par space plutôt que par dossier (portée organisation). */
    bySpace?: boolean;
    /** Fichiers dont le nom peut apparaître dans « Plus gros fichiers » (null = tous). */
    listableFileIds?: Set<string> | null;
}

type Computed = Omit<FileStatsResponse, 'scope' | 'canSeeMembers' | 'users' | 'tagsMeta' | 'spacesMeta'>;

/** Famille d'un type MIME (déclaré par le client : indicatif, jamais vérifié). */
export function fileFamily(mime: string): FileFamily {
    const m = mime.toLowerCase();
    if (m.startsWith('image/')) return 'image';
    if (m.startsWith('video/')) return 'video';
    if (m.startsWith('audio/')) return 'audio';
    if (m === 'application/pdf') return 'pdf';
    if (/zip|rar|tar|7z|gzip|bzip|compressed/.test(m)) return 'archive';
    if (/msword|officedocument|opendocument|ms-excel|ms-powerpoint|rtf|csv/.test(m)) return 'document';
    if (m.startsWith('text/') || /json|xml|javascript|typescript|yaml|x-sh/.test(m)) return 'text';
    return 'other';
}

const FAMILIES: FileFamily[] = ['image', 'video', 'audio', 'pdf', 'document', 'archive', 'text', 'other'];

export function computeFileStats(input: FileStatsInput): Computed {
    const { period, now, files } = input;
    const prev = previousPeriod(period);
    const keyOf = bucketKeyFn(period);
    const keys = bucketKeys(period);
    const keyIndex = new Map(keys.map((k, i) => [k, i]));
    const sum = (rows: FileRow[]) => rows.reduce((acc, f) => acc + f.size, 0);

    const added = files.filter(f => inRange(f.createdAt, period));
    const addedPrev = files.filter(f => inRange(f.createdAt, prev));
    const dormant = files.filter(f => now.getTime() - f.updatedAt.getTime() > DORMANT_AFTER_DAYS * DAY_MS);

    // ── Évolution : envois par tranche et volume cumulé (fichiers encore présents) ──
    const uploads = new Array<number>(keys.length).fill(0);
    const bytes = new Array<number>(keys.length).fill(0);
    let before = 0;
    for (const f of files) {
        if (f.createdAt.getTime() < period.from.getTime()) { before += f.size; continue; }
        if (f.createdAt.getTime() > period.to.getTime()) continue;
        const i = keyIndex.get(keyOf(f.createdAt));
        if (i === undefined) continue;
        uploads[i]!++;
        bytes[i]! += f.size;
    }
    let cumulative = before;
    const series = keys.map((bucket, i) => {
        cumulative += bytes[i]!;
        return { bucket, uploads: uploads[i]!, bytes: bytes[i]!, cumulativeBytes: cumulative };
    });

    // ── Types ───────────────────────────────────────────────────────────────
    const byFamily = new Map<FileFamily, { files: number; bytes: number }>();
    for (const f of files) {
        const fam = fileFamily(f.mimeType);
        const row = byFamily.get(fam) ?? { files: 0, bytes: 0 };
        row.files++;
        row.bytes += f.size;
        byFamily.set(fam, row);
    }
    const types = FAMILIES.filter(f => byFamily.has(f)).map(family => ({ family, ...byFamily.get(family)! }))
        .sort((a, b) => b.bytes - a.bytes);

    // ── Par membre ──────────────────────────────────────────────────────────
    const memberIds = new Set([...input.memberIds, ...files.map(f => f.ownerId)]);
    const members = [...memberIds].map(userId => {
        const mine = files.filter(f => f.ownerId === userId);
        const last = mine.reduce<Date | null>((acc, f) => (!acc || f.createdAt > acc ? f.createdAt : acc), null);
        return {
            userId,
            files: mine.length,
            bytes: sum(mine),
            added: mine.filter(f => inRange(f.createdAt, period)).length,
            lastAt: last ? last.toISOString() : null,
        };
    });

    // ── Dossiers de premier niveau (sous-dossiers compris) ──────────────────
    const folderById = new Map(input.folders.map(f => [f.id, f]));
    const topLevelOf = (folderId: string | null): string | null => {
        let current = folderId ? folderById.get(folderId) : undefined;
        // Garde-fou contre une boucle parentId (donnée corrompue).
        for (let depth = 0; current?.parentId && depth < 64; depth++) {
            const parent = folderById.get(current.parentId);
            if (!parent) break;
            current = parent;
        }
        return current?.id ?? null;
    };
    const folderTotals = new Map<string | null, { files: number; bytes: number }>();
    for (const f of files) {
        const top = topLevelOf(f.folderId);
        const row = folderTotals.get(top) ?? { files: 0, bytes: 0 };
        row.files++;
        row.bytes += f.size;
        folderTotals.set(top, row);
    }
    const folders = input.bySpace ? [] : [...folderTotals.entries()]
        .map(([id, t]) => {
            const folder = id ? folderById.get(id) : undefined;
            return { id, name: folder?.name ?? 'Racine', color: folder?.color ?? null, ...t };
        })
        .sort((a, b) => b.bytes - a.bytes)
        .slice(0, LIST_LIMIT);

    const largest = files.filter(f => !input.listableFileIds || input.listableFileIds.has(f.id)).sort((a, b) => b.size - a.size).slice(0, LIST_LIMIT).map(f => ({
        id: f.id, name: f.name, mimeType: f.mimeType, size: f.size, ownerId: f.ownerId, spaceId: f.spaceId, folderId: f.folderId, createdAt: f.createdAt.toISOString(),
    }));

    const origin: Computed['origin'] = {
        space: { files: 0, bytes: 0 },
        messages: { files: 0, bytes: 0 },
        tasks: { files: 0, bytes: 0 },
    };
    for (const f of files) {
        const o = f.messageId || f.dmMessageId ? origin.messages : f.taskId ? origin.tasks : origin.space;
        o.files++;
        o.bytes += f.size;
    }

    const spaceTotals = new Map<string | null, { spaceId: string | null; files: number; bytes: number }>();
    if (input.bySpace) {
        for (const f of files) {
            let row = spaceTotals.get(f.spaceId);
            if (!row) spaceTotals.set(f.spaceId, row = { spaceId: f.spaceId, files: 0, bytes: 0 });
            row.files++;
            row.bytes += f.size;
        }
    }
    const spaces = [...spaceTotals.values()].sort((a, b) => b.bytes - a.bytes);

    // ── Lien avec les tâches et les tags ────────────────────────────────────
    const fileById = new Map(files.map(f => [f.id, f]));
    const linked = new Set<string>();
    const byTag = new Map<string, Set<string>>();
    let tasksWithFiles = 0;
    for (const t of input.tasks) {
        const present = t.fileIds.filter(id => fileById.has(id));
        if (present.length > 0) tasksWithFiles++;
        for (const id of present) {
            linked.add(id);
            for (const tagId of t.tagIds) {
                let set = byTag.get(tagId);
                if (!set) byTag.set(tagId, set = new Set());
                set.add(id);
            }
        }
    }
    const tags = [...byTag.entries()]
        .map(([tagId, ids]) => ({ tagId, files: ids.size, bytes: [...ids].reduce((acc, id) => acc + fileById.get(id)!.size, 0) }))
        .sort((a, b) => b.bytes - a.bytes);

    return {
        period: { from: period.from.toISOString(), to: period.to.toISOString(), timezone: period.timezone, granularity: period.granularity, buckets: keys },
        kpis: {
            files: files.length,
            bytes: sum(files),
            folders: input.folders.length,
            added: added.length,
            addedBytes: sum(added),
            previous: { added: addedPrev.length, addedBytes: sum(addedPrev) },
            dormant: { files: dormant.length, bytes: sum(dormant) },
        },
        quota: input.quota,
        series,
        types,
        members,
        folders,
        largest,
        origin,
        spaces,
        tasks: { filesLinkedToTasks: linked.size, tasksWithFiles, tasksTotal: input.tasks.length },
        tags,
    };
}
