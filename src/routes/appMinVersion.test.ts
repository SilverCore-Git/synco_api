import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import express from 'express';
import type { Server } from 'http';
import { DEFAULT_APP_MIN_VERSION, createAppMinVersionRouter, parseAppMinVersion } from './appMinVersion.js';

describe('parseAppMinVersion', () => {
    test('absente ou vide : défaut sûr', () => {
        expect(parseAppMinVersion(undefined)).toBe(DEFAULT_APP_MIN_VERSION);
        expect(parseAppMinVersion('')).toBe(DEFAULT_APP_MIN_VERSION);
    });
    test('valeur illisible : défaut sûr', () => {
        for (const bad of ['abc', '1.2', '1.2.x', '1.2.3.4', '<script>', '-1.0.0']) expect(parseAppMinVersion(bad)).toBe('0.0.0');
    });
    test('valeur valide normalisée', () => {
        expect(parseAppMinVersion('1.4.2')).toBe('1.4.2');
        expect(parseAppMinVersion(' v2.0.10 ')).toBe('2.0.10');
        expect(parseAppMinVersion('1.5.0-beta.1+abc')).toBe('1.5.0');
    });
});

describe('GET /min-version', () => {
    let value: string | undefined;
    let server: Server;
    let base = '';
    beforeAll(async () => {
        const app = express();
        app.use('/api/app', createAppMinVersionRouter(() => value));
        await new Promise<void>((r) => { server = app.listen(0, () => r()); });
        base = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/app`;
    });
    afterAll(() => { server.close(); });

    test('publique, sans authentification, renvoie la version configurée', async () => {
        value = '1.7.0';
        const res = await fetch(`${base}/min-version`);
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ minVersion: '1.7.0', requiredVersion: '0.0.0' });
    });
    test('variable absente : 0.0.0', async () => {
        value = undefined;
        expect(await (await fetch(`${base}/min-version`)).json()).toEqual({ minVersion: '0.0.0', requiredVersion: '0.0.0' });
    });
    test('lecture seule : POST refusé', async () => {
        const res = await fetch(`${base}/min-version`, { method: 'POST' });
        expect(res.status).toBe(404);
    });
});
