import { SUPER_ADMIN_ID } from '@/config/admin.config.js';
import type { Db } from '@/services/aiRuntime/conversationDeps.js';
import type { ServiceCtx } from '@/services/aiRuntime/conversationResult.js';
import { AccountDeletionIncomplete, AccountDeletionRefused, IdentityDeletionFailed, defaultAccountDeletionDeps, deleteAccount } from './accountDeletion.js';
import type { ExportDeps } from './exportService.js';
import { generateExport } from './exportService.js';
import type { PurgeOpsDeps } from './manualPurge.js';
import { defaultMessenger } from './privacyMessenger.js';
import type { EraseDeps, RequestDeps } from './privacyRequests.js';
import type { PurgeTask } from './purgeEngine.js';
import type { StudyDeps } from './sizeStudy.js';

/**
 * Dépendances de production des routes RGPD (R3, R4). Chargement paresseux : importer les routeurs
 * ne demande ni base ni SMTP (les routeurs sont testés avec une base en mémoire).
 */
export interface PrivacyRouteDeps {
    db(): Promise<Db>;
    now(): Date;
    /** Contexte de service (purges, durées) à l'instant courant. */
    svc(): Promise<ServiceCtx>;
    tasks(): Promise<readonly PurgeTask[]>;
    requests(): Promise<RequestDeps>;
    erase(): Promise<EraseDeps>;
    exports(): Promise<ExportDeps>;
    /** Étude de taille précise (PC125) : client SANS extension de chiffrement en production. */
    study(): Promise<StudyDeps>;
    /** Lance une génération après la réponse (jamais bloquante ; les erreurs sont absorbées). */
    schedule(task: () => Promise<void>): void;
    superAdminId(): string;
}

export function classifyDeletionError(error: unknown): ReturnType<EraseDeps['classify']> {
    if (error instanceof AccountDeletionRefused) return error.code;
    if (error instanceof IdentityDeletionFailed) return 'identity_failed';
    if (error instanceof AccountDeletionIncomplete) return 'incomplete';
    return 'other';
}

export function defaultPrivacyRouteDeps(): PrivacyRouteDeps {
    const db = async (): Promise<Db> => (await import('@/lib/prisma.js')).prisma;
    const now = (): Date => new Date();
    return {
        db,
        now,
        async svc() {
            const [{ makeCtx }, { defaultConversationDeps }] = await Promise.all([import('@/services/aiRuntime/conversationResult.js'), import('@/services/aiRuntime/conversationDeps.js')]);
            return makeCtx(defaultConversationDeps);
        },
        async tasks() {
            return (await import('./purgeTasks.js')).PURGE_TASKS;
        },
        async requests() {
            const database = await db();
            return { db: database, now, messenger: await defaultMessenger(database) };
        },
        async erase() {
            const database = await db();
            const accountDeps = { ...(await defaultAccountDeletionDeps()), db: database };
            return {
                db: database,
                now,
                messenger: await defaultMessenger(database),
                deleteAccount: async (userId: string) => { await deleteAccount(userId, { identity: 'required' }, accountDeps); },
                classify: classifyDeletionError,
            };
        },
        async exports() {
            const database = await db();
            return { db: database, now, messenger: await defaultMessenger(database) };
        },
        async study() {
            const [{ plainClient }, { studySource }, { randomUUID }] = await Promise.all([import('./plainPrisma.js'), import('./sizeStudy.js'), import('node:crypto')]);
            return { db: await db(), source: studySource(plainClient()), now, holder: randomUUID() };
        },
        schedule(task) {
            setImmediate(() => {
                task().catch((error: unknown) => console.error('[privacy] tâche en arrière-plan :', error instanceof Error ? error.name : 'error'));
            });
        },
        superAdminId: () => SUPER_ADMIN_ID,
    };
}

export { generateExport };
export type { PurgeOpsDeps };
