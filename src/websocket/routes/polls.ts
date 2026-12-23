import { Server, Socket } from 'socket.io';
import { pollKindSchema, type PollKind } from '@/services/polls/pollLogic.js';
import { addOtherOption, castVote, closePoll, getPoll, listVoters } from '@/services/polls/pollService.js';
import type { ServiceResult } from '@/services/ai/serviceResult.js';

/**
 * Sondages (synco_app/vibe/features/POLLS_FEATURE.md). Chaque évènement répond par accusé de réception :
 * l'état du sondage vu par l'émetteur, ou `{ error }`. Diffusion : `poll:updated` (état public, salle du message)
 * et `poll:my-votes` (salle `user:<id>`, ses autres appareils). La création passe par l'envoi du message
 * (`send-message` / `dm:send-message` avec `poll`).
 */

interface PollRef { kind?: unknown; messageId?: unknown }
type Ack = (res: unknown) => void;

export default (_io: Server, socket: Socket) => {

    const handle = <T>(event: string, run: (userId: string, kind: PollKind, payload: PollRef & Record<string, unknown>) => Promise<ServiceResult<T>>) => {
        socket.on(event, async (payload: PollRef & Record<string, unknown>, ack?: Ack) => {
            const reply: Ack = typeof ack === 'function' ? ack : () => {};
            try {
                const userId = socket.data.userId as string | undefined;
                if (!userId) return reply({ error: 'Non autorisé.' });
                const kind = pollKindSchema.safeParse(payload?.kind);
                if (!kind.success) return reply({ error: 'Sondage introuvable.' });
                const result = await run(userId, kind.data, payload);
                reply(result.ok ? result.data : { error: result.error });
            } catch (err) {
                console.error(`[polls] ${event}`, err);
                reply({ error: 'Erreur interne du serveur.' });
            }
        });
    };

    handle('poll:get', (userId, kind, p) => getPoll(userId, kind, p.messageId));
    handle('poll:vote', (userId, kind, p) => castVote(userId, kind, p.messageId, p.optionIds));
    handle('poll:add-option', (userId, kind, p) => addOtherOption(userId, kind, p.messageId, { label: p.label, iv: p.iv, keyVersion: p.keyVersion }));
    handle('poll:close', (userId, kind, p) => closePoll(userId, kind, p.messageId));
    handle('poll:voters', (userId, kind, p) => listVoters(userId, kind, p.messageId, p.optionId));

};
