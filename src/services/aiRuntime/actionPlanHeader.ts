import type { Request } from 'express';
import { PLAN_HEADER, parsePlanHeader } from './actionPlanSchemas.js';
import { defaultConversationDeps } from './conversationDeps.js';
import { errorTag, makeCtx } from './conversationResult.js';
import type { RecordedOutput } from './actionPlanState.js';

/**
 * En-tête facultatif `X-Synco-Plan: <planId>/<n>` des routes de création de l'utilisateur (catégorie, salon, dossier,
 * fichier texte ; synco_ai_runtime/docs/plan/12 §8.5, §12.1). Les routes l'appellent APRÈS avoir créé l'objet ; sans
 * l'en-tête (ou malformé), aucune lecture n'est faite. L'en-tête n'a AUCUN effet sur les droits : aucun refus nouveau,
 * la réponse de la route n'est jamais modifiée ni retardée par une erreur (journalisée sans contenu).
 */
export async function recordPlanOutputFromRequest(req: Request, output: RecordedOutput, orgId?: string): Promise<void> {
    const ref = parsePlanHeader(req.header(PLAN_HEADER));
    if (!ref || !req.user) return;
    try {
        const ctx = await makeCtx(defaultConversationDeps);
        const { recordDevicePlanOutput } = await import('./actionPlanExec.js');
        await recordDevicePlanOutput(ctx, req.user.sub, ref, output, orgId);
    } catch (error) {
        console.error('[aiRuntime] en-tête X-Synco-Plan ignoré:', errorTag(error));
    }
}

/** Route d'ouverture d'un envoi CDN : réserve le `fileId` sur l'action, sans enregistrer de sortie (12 §8.5). */
export async function reservePlanUploadFromRequest(req: Request, output: RecordedOutput, orgId?: string): Promise<void> {
    const ref = parsePlanHeader(req.header(PLAN_HEADER));
    if (!ref || !req.user) return;
    try {
        const ctx = await makeCtx(defaultConversationDeps);
        const { reserveDevicePlanUpload } = await import('./actionPlanExec.js');
        await reserveDevicePlanUpload(ctx, req.user.sub, ref, output, orgId);
    } catch (error) {
        console.error('[aiRuntime] en-tête X-Synco-Plan ignoré:', errorTag(error));
    }
}

/** Finalisation d'un envoi CDN (appel interne du CDN) : enregistre la sortie si l'action avait réservé ce fichier. */
export async function recordPlanUploadFinalized(ownerId: string, output: RecordedOutput, orgId?: string): Promise<void> {
    try {
        const ctx = await makeCtx(defaultConversationDeps);
        const { recordDevicePlanUpload } = await import('./actionPlanExec.js');
        await recordDevicePlanUpload(ctx, ownerId, output, orgId);
    } catch (error) {
        console.error('[aiRuntime] envoi du plan non enregistré:', errorTag(error));
    }
}
