import type { Db } from '@/services/aiRuntime/conversationDeps.js';
import type { AccessResult } from '@/utils/access.js';

/**
 * Fichier de transcription d'appel (L19a, CALL_TRANSCRIPTION_FEATURE.md §4.4, §4.7) : rangé dans un dossier d'espace
 * mais chiffré sous la clé du SALON (`threadId`). Seul le finaliseur d'une transcription en finalisation (bail valide)
 * en dépose, dans le dossier que l'API a créé pour lui (`pendingFolderId`, droits déjà posés), dans l'espace du salon ; `threadId` ne se combine avec aucune autre
 * destination (message, MP, tâche). Sans cette règle, n'importe quel membre d'un espace pourrait marquer ses fichiers
 * du `threadId` d'un salon.
 *
 * Retourne `null` si la destination est permise, sinon le refus à renvoyer. Base et contrôle d'accès injectés (tests).
 */
export type ThreadFileTargetResult = { ok: false; status: number; error: string } | null;

export async function checkThreadFileTarget(
    db: Pick<Db, 'thread' | 'workSpace' | 'callTranscript' | 'folder'>,
    requireThreadAccess: (userId: string, threadId: string) => Promise<AccessResult>,
    now: Date,
    ownerId: string,
    t: { orgId?: string; workspaceId?: string; folderId?: string; messageId?: string; dmMessageId?: string; taskId?: string; threadId: string },
): Promise<ThreadFileTargetResult> {
    const refuse = (error: string): ThreadFileTargetResult => ({ ok: false, status: 403, error });
    if (t.messageId || t.dmMessageId || t.taskId || !t.folderId || !t.orgId) return refuse('Invalid thread file');
    const thread = await db.thread.findUnique({ where: { id: t.threadId }, select: { organizationId: true, workspaceId: true } });
    if (!thread) return refuse('Invalid thread');
    let threadOrg: string | null = thread.organizationId;
    if (!threadOrg && thread.workspaceId) {
        // Le salon d'un espace : l'org est celle de l'espace (le salon n'a pas d'organizationId).
        const space = await db.workSpace.findUnique({ where: { id: thread.workspaceId }, select: { orgId: true } });
        threadOrg = space?.orgId ?? null;
    }
    if (threadOrg !== t.orgId || (thread.workspaceId ?? undefined) !== t.workspaceId) return refuse('Invalid thread');
    if (!(await requireThreadAccess(ownerId, t.threadId)).ok) return refuse('Invalid thread');
    const transcript = await db.callTranscript.findFirst({
        where: { threadId: t.threadId, orgId: t.orgId, status: 'finalizing', finalizerUserId: ownerId, finalizerLeaseUntil: { gt: now }, pendingFolderId: t.folderId },
        select: { id: true },
    });
    if (!transcript) return refuse('Invalid thread');
    const folder = await db.folder.findFirst({ where: { id: t.folderId, orgId: t.orgId }, select: { ownerId: true, workspaceId: true } });
    if (!folder || folder.ownerId !== ownerId || (folder.workspaceId ?? undefined) !== t.workspaceId) return refuse('Invalid folder');
    return null;
}
