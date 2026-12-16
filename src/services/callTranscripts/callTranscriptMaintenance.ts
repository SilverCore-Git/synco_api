import { defaultTranscriptDeps } from './callTranscriptDeps.js';
import { sweepActiveTranscripts } from './callTranscriptService.js';

/**
 * Entretien des transcriptions d'appel, toutes les 5 minutes (idempotent : plusieurs processus API peuvent le lancer, un
 * arrêt conditionné par `status = 'active'` ne s'applique qu'une fois) : arrêt après 4 h, ou quand la salle LiveKit est
 * vide. La purge à 30 jours des segments jamais finalisés est une tâche RGPD (`privacy/purgeTasks.ts`).
 */
const INTERVAL_MS = 5 * 60 * 1000;

export function startCallTranscriptMaintenance(): void {
    const tick = async () => {
        try {
            await sweepActiveTranscripts(defaultTranscriptDeps);
        } catch (error) {
            console.error('[call-transcription] entretien :', error instanceof Error ? error.name : 'erreur');
        }
    };
    setInterval(() => void tick(), INTERVAL_MS).unref();
}
