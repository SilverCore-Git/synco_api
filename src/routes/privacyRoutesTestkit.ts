import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import type { Server } from 'http';
import type { AddressInfo } from 'net';
import { FakeDb, resetRequestSequence } from '../services/aiRuntime/conversationTestkit.js';
import { makeTestDeps } from '../services/aiRuntime/conversationTestApp.js';
import { makeCtx } from '../services/aiRuntime/conversationResult.js';
import type { BuiltEmail } from '../services/emailBuilder.js';
import type { StudySource } from '../privacy/sizeStudy.js';
import type { PrivacyMessenger } from '../privacy/privacyMessenger.js';
import { PURGE_TASKS } from '../privacy/purgeTasks.js';
import type { PrivacyRouteDeps } from '../privacy/privacyWiring.js';

/**
 * Banc d'essai des routeurs RGPD : base en mémoire, messager espion, identité lue dans l'en-tête
 * `x-user` (en production, `authMiddleware` pose `req.user` à partir du jeton). Ce n'est pas un test.
 */

export const SUPER = 'super-admin';

/** Source d'étude sur la base en mémoire : pages par curseur sur `id`, comme le vrai parcours. */
export function studyFakeSource(fake: FakeDb): StudySource {
    return {
        async page(model, idField, after, take, columns) {
            const name = model.charAt(0).toLowerCase() + model.slice(1);
            const rows = [...fake.table(name)].filter((row) => after === null || String(row[idField]) > String(after)).sort((a, b) => String(a[idField]).localeCompare(String(b[idField])));
            return rows.slice(0, take).map((row) => Object.fromEntries(columns.map((column) => [column, row[column]])));
        },
        async count(model) { return fake.table(model.charAt(0).toLowerCase() + model.slice(1)).length; },
    };
}

export interface Bench {
    fake: FakeDb;
    sent: Array<{ to: string; mail: BuiltEmail }>;
    notified: Array<{ userId: string; title: string; body: string }>;
    /** Tâches en arrière-plan en attente ; `flush()` les exécute (comme `setImmediate` en production). */
    background: Array<() => Promise<void>>;
    flush(): Promise<void>;
    erased: string[];
    deps: PrivacyRouteDeps;
    start(mount: (app: Express, deps: PrivacyRouteDeps) => void): Promise<{ call(user: string | null, method: string, path: string, body?: unknown, headers?: Record<string, string>): Promise<{ status: number; body: unknown; text: string; headers: Headers }>; close(): void }>;
}

export function makeBench(): Bench {
    resetRequestSequence();
    const fake = new FakeDb();
    const sent: Bench['sent'] = [];
    const notified: Bench['notified'] = [];
    const background: Array<() => Promise<void>> = [];
    const erased: string[] = [];
    const messenger: PrivacyMessenger = {
        async notify(userId, title, body) { notified.push({ userId, title, body }); },
        async email(to, mail) { sent.push({ to, mail }); return true; },
    };
    const now = () => fake.now();
    const { deps: conversation } = makeTestDeps(fake);
    const deps: PrivacyRouteDeps = {
        db: async () => fake.asDb(),
        now,
        svc: () => makeCtx(conversation),
        tasks: async () => PURGE_TASKS,
        requests: async () => ({ db: fake.asDb(), now, messenger }),
        exports: async () => ({ db: fake.asDb(), now, messenger }),
        erase: async () => ({
            db: fake.asDb(), now, messenger,
            async deleteAccount(userId) { erased.push(userId); },
            classify: () => 'other',
        }),
        study: async () => ({ db: fake.asDb(), source: studyFakeSource(fake), now, holder: 'test-holder', pause: async () => {} }),
        schedule(task) { background.push(task); },
        superAdminId: () => SUPER,
    };
    return {
        fake, sent, notified, background, erased, deps,
        async flush() {
            while (background.length > 0) await background.shift()!();
        },
        async start(mount) {
            const app = express();
            app.use(express.json());
            app.use((req: Request, _res: Response, next: NextFunction) => {
                const user = req.header('x-user');
                const authTime = Number(req.header('x-auth-time'));
                if (user) Object.assign(req, { user: { sub: user, ...(req.header('x-auth-time') && Number.isFinite(authTime) ? { auth_time: authTime } : {}) } });
                next();
            });
            mount(app, deps);
            const server: Server = app.listen(0);
            await new Promise<void>((resolve) => server.once('listening', () => resolve()));
            const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
            return {
                async call(user, method, path, body, headers) {
                    const res = await fetch(`${base}${path}`, {
                        method,
                        headers: { ...(user ? { 'x-user': user } : {}), ...(headers ?? {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
                        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
                    });
                    const text = await res.text();
                    let parsed: unknown = null;
                    try { parsed = JSON.parse(text); } catch { /* corps non JSON */ }
                    return { status: res.status, body: parsed, text, headers: res.headers };
                },
                close: () => server.close(),
            };
        },
    };
}
