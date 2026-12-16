import { Prisma } from '@prisma/client';

/**
 * Signal temps réel « la liste de tes conversations Synco AI a changé » :
 *
 *   ai:sessions-changed  (room `user:<userId>`)  { orgId }
 *
 * Remplace le sondage toutes les 30 s du dock (synco_app, AgentDockColumn.vue). Le statut d'une conversation
 * est écrit à une vingtaine d'endroits (bail, plans d'action, délégations, maintenance…) : plutôt que d'y
 * semer des émissions qu'un ajout futur oublierait, une extension Prisma observe TOUTES les écritures sur
 * `aiChatSession`. Le signal ne porte aucun contenu : l'app relit `GET /ai/sessions`, qui applique ses droits.
 *
 * Seules les écritures qui touchent un champ visible dans la liste émettent : une écriture de `messages` seule
 * (flux d'une réponse) n'en émet pas. Les émissions d'un même (utilisateur, org) sont regroupées sur
 * COALESCE_MS : une rafale n'en produit qu'une, et une écriture faite dans une transaction a le temps d'être
 * validée avant que l'app ne relise.
 */

export const SESSIONS_CHANGED_EVENT = 'ai:sessions-changed';
export const COALESCE_MS = 250;

/** Champs rendus par `GET /api/orgs/:orgId/ai/sessions` et lus par le dock (statut, bulles, groupes, titres). */
const LISTED_FIELDS = new Set([
    'title', 'status', 'regime', 'runtimeId', 'lastErrorCode', 'awaitingKey', 'statusChangedAt', 'encryptionScheme',
]);

type Op = 'create' | 'createMany' | 'createManyAndReturn' | 'update' | 'updateMany' | 'updateManyAndReturn' | 'upsert' | 'delete' | 'deleteMany';
const WRITE_OPS = new Set<string>(['create', 'createMany', 'createManyAndReturn', 'update', 'updateMany', 'updateManyAndReturn', 'upsert', 'delete', 'deleteMany']);

/** Vrai si l'écriture peut changer ce que montre la liste des conversations. */
export function touchesListedFields(operation: string, args: unknown): boolean {
    if (!WRITE_OPS.has(operation)) return false;
    const op = operation as Op;
    if (op === 'delete' || op === 'deleteMany' || op.startsWith('create') || op === 'upsert') return true;
    const data = (args as { data?: unknown } | undefined)?.data;
    if (!data || typeof data !== 'object') return false;
    return Object.keys(data).some(k => LISTED_FIELDS.has(k));
}

export interface Owner { userId: string; orgId: string }

/** Propriétaires portés directement par les données d'une création (`userId`/`orgId` scalaires). */
export function ownersFromCreateData(data: unknown): Owner[] {
    const rows = Array.isArray(data) ? data : [data];
    const out: Owner[] = [];
    for (const r of rows) {
        const { userId, orgId } = (r ?? {}) as { userId?: unknown; orgId?: unknown };
        if (typeof userId === 'string' && typeof orgId === 'string') out.push({ userId, orgId });
    }
    return out;
}

export type Emit = (room: string, event: string, payload: object) => void;

/** Regroupe les signaux par (utilisateur, org) sur `delayMs`. */
export function createCoalescer(emit: Emit, delayMs = COALESCE_MS, schedule: (fn: () => void, ms: number) => unknown = setTimeout) {
    const pending = new Set<string>();
    return (owners: readonly Owner[]): void => {
        for (const { userId, orgId } of owners) {
            const key = `${userId}\u0000${orgId}`;
            if (pending.has(key)) continue;
            pending.add(key);
            schedule(() => {
                pending.delete(key);
                emit(`user:${userId}`, SESSIONS_CHANGED_EVENT, { orgId });
            }, delayMs);
        }
    };
}

/** `@/websocket/ws.js` démarre le serveur socket.io à l'import (et importe prisma) : chargement paresseux. */
const socketEmit: Emit = (room, event, payload) => {
    import('@/websocket/ws.js')
        .then(({ io }) => { io.to(room).emit(event, payload); })
        .catch(() => undefined);
};

export const signalSessionsChanged = createCoalescer(socketEmit);

const dedupe = (owners: readonly Owner[]): Owner[] =>
    [...new Map(owners.map(o => [`${o.userId}\u0000${o.orgId}`, o])).values()];

/**
 * Extension Prisma : après une écriture réussie qui touche la liste, signale les propriétaires concernés.
 * Pour une mise à jour ou une suppression, les propriétaires sont lus AVANT l'écriture, avec le même `where`
 * (après, un filtre sur l'ancien statut ne trouverait plus rien, et une ligne supprimée n'existe plus).
 * Un échec de cette lecture n'empêche jamais l'écriture : le signal est perdu, l'app se resynchronise à la
 * reconnexion et par son filet de sécurité.
 */
export const aiSessionEventsExtension = Prisma.defineExtension(client => client.$extends({
    name: 'aiSessionEvents',
    query: {
        aiChatSession: {
            async $allOperations({ operation, args, query }) {
                if (!touchesListedFields(operation, args)) return query(args);
                const a = args as { where?: unknown; data?: unknown; create?: unknown };
                let owners: Owner[] = [];
                if (operation.startsWith('create')) {
                    owners = ownersFromCreateData(a.data);
                } else {
                    try {
                        owners = await (client as any).aiChatSession.findMany({ where: a.where ?? {}, select: { userId: true, orgId: true } });
                    } catch { /* signal perdu, l'écriture continue */ }
                    if (operation === 'upsert') owners.push(...ownersFromCreateData(a.create));
                }
                const result = await query(args);
                const count = (result as { count?: unknown } | null)?.count;
                if (count !== 0 && owners.length) signalSessionsChanged(dedupe(owners));
                return result;
            },
        },
    },
}));
