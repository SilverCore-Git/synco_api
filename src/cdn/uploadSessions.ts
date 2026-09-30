import * as fs from 'fs/promises';
import { createWriteStream } from 'fs';
import * as path from 'path';
import crypto from 'crypto';
import { pipeline } from 'stream/promises';
import type { Readable } from 'stream';
import type { ReleaseReservation } from './storageQuota.js';

/**
 * Uploads par morceaux (parts), reprenables et parallélisables.
 *
 * Le client ouvre une session en déclarant la taille totale et la taille des
 * parts, puis envoie chaque part (PUT, dans n'importe quel ordre, plusieurs
 * à la fois) ; chacune est écrite directement à son offset dans un fichier
 * unique, sans assemblage final ni copie. Une part en échec se renvoie
 * seule. À la fin, le fichier est déplacé (rename) dans le stockage.
 *
 * Les données sont opaques ici : pour un fichier E2EE, chaque part est un
 * morceau chiffré indépendamment par le client (format v2, cf.
 * synco_app/src/assets/utils/chunkedCrypto.ts).
 *
 * Les fichiers en cours vivent dans <stockage>/.uploads pour que le rename
 * final reste sur le même système de fichiers.
 *
 * L'état des sessions est en mémoire : un seul processus API. Un déploiement
 * multi-processus devra partager cet état (ou router par uploadId).
 */

export const MIN_PART_SIZE = 64 * 1024;
export const MAX_PART_SIZE = 32 * 1024 * 1024;
export const MAX_PARTS = 10_000;
export const MAX_SESSIONS_PER_USER = 16;
/** Session sans activité au-delà de cette durée : abandonnée. */
export const SESSION_IDLE_TTL_MS = 6 * 60 * 60 * 1000;

export interface UploadSessionTarget {
    orgId: string;
    workspaceId?: string;
    messageId?: string;
    dmMessageId?: string;
    folderId?: string;
    taskId?: string;
}

export interface UploadSessionInit extends UploadSessionTarget {
    ownerId: string;
    fileName: string;
    mimeType?: string;
    size: number;
    partSize: number;
    isE2EE: boolean;
    encryptedFileKey?: string;
    keyVersion?: number;
    iv?: string;
}

export interface UploadSession extends UploadSessionInit {
    id: string;
    partCount: number;
    dataPath: string;
    received: Uint8Array;
    receivedCount: number;
    /** Parts en cours d'écriture : la finalisation attend qu'il n'y en ait plus. */
    writing: number;
    state: 'open' | 'completing';
    lastActivity: number;
    release: ReleaseReservation;
}

export class UploadSessionError extends Error {
    constructor(public status: number, message: string) {
        super(message);
        this.name = 'UploadSessionError';
    }
}

export function computePartCount(size: number, partSize: number): number {
    return Math.max(1, Math.ceil(size / partSize));
}

export function expectedPartLength(session: Pick<UploadSession, 'size' | 'partSize' | 'partCount'>, index: number): number {
    if (index < session.partCount - 1) return session.partSize;
    return session.size - session.partSize * (session.partCount - 1);
}

export class UploadSessionStore {

    private sessions = new Map<string, UploadSession>();
    private ready: Promise<void> | null = null;
    private sweeper: ReturnType<typeof setInterval> | null = null;

    constructor(private dir: string, private now: () => number = Date.now) {}

    /**
     * Crée le répertoire de travail. Les sessions ne survivent pas à un
     * redémarrage : les fichiers partiels d'une exécution précédente sont
     * supprimés.
     */
    private ensureReady(): Promise<void> {
        if (!this.ready) {
            this.ready = (async () => {
                await fs.rm(this.dir, { recursive: true, force: true });
                await fs.mkdir(this.dir, { recursive: true });
            })();
        }
        return this.ready;
    }

    startSweeper(intervalMs = 10 * 60 * 1000): void {
        if (this.sweeper) return;
        this.sweeper = setInterval(() => { this.sweepIdle().catch(() => {}); }, intervalMs);
        this.sweeper.unref?.();
    }

    async sweepIdle(): Promise<number> {
        const limit = this.now() - SESSION_IDLE_TTL_MS;
        let removed = 0;
        for (const session of [...this.sessions.values()]) {
            if (session.lastActivity < limit && session.writing === 0 && session.state === 'open') {
                await this.abort(session);
                removed++;
            }
        }
        return removed;
    }

    countForUser(ownerId: string): number {
        let n = 0;
        for (const s of this.sessions.values()) if (s.ownerId === ownerId) n++;
        return n;
    }

    /**
     * Valide la géométrie déclarée (taille, parts) — à appeler AVANT de
     * réserver du quota.
     */
    static validateGeometry(size: number, partSize: number, maxBytes: number): void {
        if (!Number.isSafeInteger(size) || size < 0) {
            throw new UploadSessionError(400, 'Taille invalide.');
        }
        if (size > maxBytes) {
            throw new UploadSessionError(413, 'Fichier trop volumineux.');
        }
        if (!Number.isSafeInteger(partSize) || partSize < MIN_PART_SIZE || partSize > MAX_PART_SIZE) {
            throw new UploadSessionError(400, 'Taille de part invalide.');
        }
        if (computePartCount(size, partSize) > MAX_PARTS) {
            throw new UploadSessionError(400, 'Trop de parts pour cette taille de fichier.');
        }
    }

    async create(init: UploadSessionInit, release: ReleaseReservation): Promise<UploadSession> {
        await this.ensureReady();

        const id = crypto.randomUUID();
        const partCount = computePartCount(init.size, init.partSize);
        const dataPath = path.join(this.dir, `${id}.part`);

        // Fichier vide créé d'emblée : chaque part s'écrit ensuite à son
        // offset (flags r+), dans n'importe quel ordre.
        await (await fs.open(dataPath, 'w')).close();

        const session: UploadSession = {
            ...init,
            id,
            partCount,
            dataPath,
            received: new Uint8Array(partCount),
            receivedCount: 0,
            writing: 0,
            state: 'open',
            lastActivity: this.now(),
            release,
        };
        this.sessions.set(id, session);
        return session;
    }

    /** Session appartenant à ownerId, sinon 404 (on ne révèle pas son existence). */
    get(id: string, ownerId: string): UploadSession {
        const session = this.sessions.get(id);
        if (!session || session.ownerId !== ownerId) {
            throw new UploadSessionError(404, 'Session d\'upload introuvable.');
        }
        return session;
    }

    receivedParts(session: UploadSession): number[] {
        const parts: number[] = [];
        session.received.forEach((v, i) => { if (v) parts.push(i); });
        return parts;
    }

    /**
     * Écrit une part à son offset. La longueur doit être exactement celle
     * attendue (partSize, ou le reste pour la dernière) : une part tronquée
     * ou trop longue est refusée et n'est pas marquée reçue.
     */
    async writePart(session: UploadSession, index: number, body: Readable, declaredLength?: number): Promise<void> {
        if (session.state !== 'open') {
            throw new UploadSessionError(409, 'Upload en cours de finalisation.');
        }
        if (!Number.isInteger(index) || index < 0 || index >= session.partCount) {
            throw new UploadSessionError(400, 'Index de part invalide.');
        }

        const expected = expectedPartLength(session, index);
        if (declaredLength !== undefined && declaredLength !== expected) {
            throw new UploadSessionError(400, `Taille de part invalide (attendu ${expected} octets).`);
        }

        session.writing++;
        session.lastActivity = this.now();
        let written = 0;

        try {
            await pipeline(
                body,
                async function* (source: AsyncIterable<Buffer>) {
                    for await (const chunk of source) {
                        written += chunk.length;
                        if (written > expected) {
                            throw new UploadSessionError(413, 'Part plus grande que prévu.');
                        }
                        yield chunk;
                    }
                },
                createWriteStream(session.dataPath, { flags: 'r+', start: index * session.partSize })
            );
        } finally {
            session.writing--;
            session.lastActivity = this.now();
        }

        if (written !== expected) {
            throw new UploadSessionError(400, 'Part incomplète.');
        }

        if (!session.received[index]) {
            session.received[index] = 1;
            session.receivedCount++;
        }
    }

    /**
     * Passe la session en finalisation : toutes les parts doivent être reçues
     * et aucune en cours d'écriture. Le fichier complet est alors à
     * session.dataPath ; l'appelant le déplace puis appelle finish().
     */
    beginComplete(session: UploadSession): void {
        if (session.state !== 'open') {
            throw new UploadSessionError(409, 'Upload déjà en cours de finalisation.');
        }
        if (session.writing > 0) {
            throw new UploadSessionError(409, 'Des parts sont encore en cours d\'envoi.');
        }
        if (session.receivedCount !== session.partCount) {
            throw new UploadSessionError(409, `Parts manquantes (${session.partCount - session.receivedCount}).`);
        }
        session.state = 'completing';
    }

    /** Fin de vie normale : le fichier a été déplacé (ou supprimé) par l'appelant. */
    async finish(session: UploadSession): Promise<void> {
        this.sessions.delete(session.id);
        session.release();
        await fs.unlink(session.dataPath).catch(() => {});
    }

    async abort(session: UploadSession): Promise<void> {
        await this.finish(session);
    }

}
