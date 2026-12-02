import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import express from 'express';
import { readFileSync } from 'fs';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import { DATA_CATALOG } from '../privacy/catalog.js';
import type { CatalogPayload, RegisterPayload } from '../privacy/catalogExport.js';
import adminPrivacyRouter from './adminPrivacy.js';

/**
 * `GET /api/admin/privacy/catalog` (C2 §4, §6). Le routeur est testé seul, sans base ; les droits
 * (auth, bannissement, admin) sont vérifiés sur le montage dans index.ts, lu comme texte.
 */

const SRC = new URL('../', import.meta.url).pathname;
let server: Server;
let base = '';

beforeAll(async () => {
    const app = express();
    app.use('/api/admin/privacy', adminPrivacyRouter);
    server = app.listen(0);
    await new Promise<void>((resolve) => server.once('listening', () => resolve()));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/admin/privacy`;
});

afterAll(() => {
    server.close();
});

describe('GET /api/admin/privacy/catalog', () => {
    test('rend le catalogue complet', async () => {
        const res = await fetch(`${base}/catalog`);
        expect(res.status).toBe(200);
        const body = (await res.json()) as CatalogPayload;
        expect(body.format).toBe('catalog');
        expect(body.count).toEqual({ total: 79, inDatabase: 63, outside: 16 });
        expect(body.dataTypes.map((entry) => entry.id)).toEqual(DATA_CATALOG.map((entry) => entry.id));
        expect(body.processors.some((processor) => processor.id === 'fcm')).toBe(true);
    });

    test("ni notes ni gaps (failles connues) pour un simple admin, en attendant PC67", async () => {
        expect(DATA_CATALOG.some((entry) => 'gaps' in entry)).toBe(true);
        expect(DATA_CATALOG.some((entry) => 'notes' in entry)).toBe(true);
        for (const format of ['', '?format=register']) {
            const text = await (await fetch(`${base}/catalog${format}`)).text();
            expect(text).not.toContain('"notes"');
            expect(text).not.toContain('"gaps"');
        }
        const body = (await (await fetch(`${base}/catalog`)).json()) as CatalogPayload;
        for (const entry of body.dataTypes) {
            expect(Object.keys(entry)).not.toContain('notes');
            expect(Object.keys(entry)).not.toContain('gaps');
        }
    });

    test('format=register : registre art. 30, champs d\'entreprise non inventés', async () => {
        const res = await fetch(`${base}/catalog?format=register`);
        expect(res.status).toBe(200);
        const body = (await res.json()) as RegisterPayload;
        expect(body.controller).toContain('[À VALIDER PAR UN JURISTE]');
        expect(body.dataProtectionOfficer).toContain('[À VALIDER PAR UN JURISTE]');
        expect(body.rows.length).toBe(DATA_CATALOG.filter((entry) => entry.personal !== 'none').length);
        const notifications = body.rows.find((row) => row.dataTypeId === 'notifications');
        expect(notifications?.recipients).toContain('Apple (APNs)');
        expect(notifications?.retention).toBe('Lues : 35 jours · non lues : 180 jours');
    });

    test('format inconnu : 400', async () => {
        const res = await fetch(`${base}/catalog?format=csv`);
        expect(res.status).toBe(400);
        const repeated = await fetch(`${base}/catalog?format=register&format=catalog`);
        expect(repeated.status).toBe(400);
    });

    test('monté derrière auth, bannissement et admin, avant /api/admin', () => {
        const index = readFileSync(`${SRC}index.ts`, 'utf8');
        const privacy = index.indexOf("app.use('/api/admin/privacy', authMiddleware, banMiddleware, adminMiddleware, adminPrivacyRouter);");
        const admin = index.indexOf("app.use('/api/admin', authMiddleware, banMiddleware, adminMiddleware, adminRouter);");
        expect(privacy).toBeGreaterThan(0);
        expect(admin).toBeGreaterThan(privacy);
    });
});
