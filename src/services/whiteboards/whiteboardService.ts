import { isUniqueViolation, type ServiceCtx } from '@/services/aiRuntime/conversationResult.js';
import {
    WHITEBOARD_MAX_BOARDS,
    WHITEBOARD_PAGE_SIZE,
    type CreateBoardBody,
    type PatchBoardBody,
    type PutSceneBody,
    type WhiteboardErrorCode,
    type WhiteboardKeyBody,
} from './whiteboardContract.js';

/**
 * Tableaux blancs personnels : lignes de (userId, orgId) seulement, `userId` venant toujours du jeton. L'API ne voit
 * que des `gcm1` ; elle garde la révision (écritures concurrentes de deux fenêtres ou deux appareils) et les plafonds.
 */

export type WbResult<T> = { ok: true; value: T } | { ok: false; code: WhiteboardErrorCode; revision?: number };
const ok = <T>(value: T): WbResult<T> => ({ ok: true, value });
const err = <T>(code: WhiteboardErrorCode, revision?: number): WbResult<T> =>
    revision === undefined ? { ok: false, code } : { ok: false, code, revision };

export interface BoardSummary {
    id: string;
    wkVersion: number;
    title: string;
    sceneBytes: number;
    revision: number;
    createdAt: Date;
    updatedAt: Date;
}
export interface Board extends BoardSummary {
    scene: string;
}

const SUMMARY = { id: true, wkVersion: true, title: true, sceneBytes: true, revision: true, createdAt: true, updatedAt: true } as const;

async function currentKeyVersion(ctx: ServiceCtx, userId: string, orgId: string): Promise<number | null> {
    const k = await ctx.db.whiteboardKey.findFirst({ where: { userId, orgId }, orderBy: { wkVersion: 'desc' }, select: { wkVersion: true } });
    return k?.wkVersion ?? null;
}

export async function getKey(ctx: ServiceCtx, userId: string, orgId: string) {
    const k = await ctx.db.whiteboardKey.findFirst({
        where: { userId, orgId },
        orderBy: { wkVersion: 'desc' },
        select: { wkVersion: true, encryptedKey: true },
    });
    return k ? ok(k) : err<typeof k & object>('key_missing');
}

/** Première clé (v1) ou suivante : refusée si une clé de version ≥ existe déjà (deux appareils au même moment). */
export async function createKey(ctx: ServiceCtx, userId: string, orgId: string, body: WhiteboardKeyBody): Promise<WbResult<{ wkVersion: number }>> {
    const current = await currentKeyVersion(ctx, userId, orgId);
    if (current !== null && body.wkVersion <= current) return err('key_exists');
    if (body.wkVersion !== (current ?? 0) + 1) return err('key_stale');
    try {
        await ctx.db.whiteboardKey.create({ data: { userId, orgId, wkVersion: body.wkVersion, encryptedKey: body.encryptedKey, createdAt: ctx.now } });
    } catch (e) {
        if (isUniqueViolation(e)) return err('key_exists');
        throw e;
    }
    return ok({ wkVersion: body.wkVersion });
}

export async function listBoards(
    ctx: ServiceCtx,
    userId: string,
    orgId: string,
    cursor?: { updatedAt: Date; id: string },
): Promise<{ boards: BoardSummary[]; next: string | null }> {
    const after = cursor
        ? { OR: [{ updatedAt: { lt: cursor.updatedAt } }, { updatedAt: cursor.updatedAt, id: { lt: cursor.id } }] }
        : {};
    const rows: BoardSummary[] = await ctx.db.whiteboard.findMany({
        where: { userId, orgId, ...after },
        orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }],
        take: WHITEBOARD_PAGE_SIZE + 1,
        select: SUMMARY,
    });
    const more = rows.length > WHITEBOARD_PAGE_SIZE;
    const boards = more ? rows.slice(0, WHITEBOARD_PAGE_SIZE) : rows;
    const last = boards[boards.length - 1];
    return { boards, next: more && last ? `${last.updatedAt.toISOString()}|${last.id}` : null };
}

export async function getBoard(ctx: ServiceCtx, userId: string, orgId: string, id: string): Promise<WbResult<Board>> {
    const row: Board | null = await ctx.db.whiteboard.findFirst({ where: { id, userId, orgId }, select: { ...SUMMARY, scene: true } });
    return row ? ok(row) : err('not_found');
}

export async function createBoard(ctx: ServiceCtx, userId: string, orgId: string, body: CreateBoardBody): Promise<WbResult<BoardSummary>> {
    if ((await currentKeyVersion(ctx, userId, orgId)) !== body.wkVersion) return err('key_stale');
    if ((await ctx.db.whiteboard.count({ where: { userId, orgId } })) >= WHITEBOARD_MAX_BOARDS) return err('too_many_boards');
    try {
        const row: BoardSummary = await ctx.db.whiteboard.create({
            data: {
                id: body.id, userId, orgId, wkVersion: body.wkVersion, title: body.title, scene: body.scene,
                sceneBytes: body.scene.length, revision: 1, createdAt: ctx.now, updatedAt: ctx.now,
            },
            select: SUMMARY,
        });
        return ok(row);
    } catch (e) {
        if (isUniqueViolation(e)) return err('board_exists');
        throw e;
    }
}

/** Écrit la scène si la révision n'a pas bougé ; sinon `board_changed` avec la révision courante (l'app fusionne). */
export async function putScene(
    ctx: ServiceCtx, userId: string, orgId: string, id: string, body: PutSceneBody,
): Promise<WbResult<{ revision: number; updatedAt: Date }>> {
    if ((await currentKeyVersion(ctx, userId, orgId)) !== body.wkVersion) return err('key_stale');
    const { count } = await ctx.db.whiteboard.updateMany({
        where: { id, userId, orgId, revision: body.expectedRevision },
        data: { scene: body.scene, sceneBytes: body.scene.length, wkVersion: body.wkVersion, revision: { increment: 1 }, updatedAt: ctx.now },
    });
    if (count === 1) return ok({ revision: body.expectedRevision + 1, updatedAt: ctx.now });
    const row = await ctx.db.whiteboard.findFirst({ where: { id, userId, orgId }, select: { revision: true } });
    return row ? err('board_changed', row.revision) : err('not_found');
}

/** Renommer : pas de contrôle de révision (le titre ne se fusionne pas, le dernier gagne). */
export async function renameBoard(
    ctx: ServiceCtx, userId: string, orgId: string, id: string, body: PatchBoardBody,
): Promise<WbResult<{ updatedAt: Date }>> {
    if ((await currentKeyVersion(ctx, userId, orgId)) !== body.wkVersion) return err('key_stale');
    const { count } = await ctx.db.whiteboard.updateMany({
        where: { id, userId, orgId, wkVersion: body.wkVersion },
        data: { title: body.title, updatedAt: ctx.now },
    });
    return count === 1 ? ok({ updatedAt: ctx.now }) : err('not_found');
}

export async function deleteBoard(ctx: ServiceCtx, userId: string, orgId: string, id: string): Promise<void> {
    await ctx.db.whiteboard.deleteMany({ where: { id, userId, orgId } });
}
