import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { Prisma } from '@prisma/client';
import {
    INBOX_RETENTION_MS,
    SESSION_EVENT_RETENTION_MS,
    THREAD_ENVELOPE_EVENT_RETENTION_MS,
    FEATURE_POLICY_EVENT_RETENTION_MS,
} from '../services/aiRuntime/runtimeMaintenance.js';
import { MEMORY_RETENTION_DAYS } from '../services/ai/memory/memoryContract.js';
import { DATA_CATALOG } from './catalog.js';
import type { DataType, RetentionAnchor } from './catalogTypes.js';
import { PROCESSORS } from './processors.js';

/**
 * Garde du catalogue (C2 §4) : exhaustivité vis-à-vis du schéma Prisma (DMMF, sans SQL), cohérence
 * des durées, durées décidées figées.
 */

const entries: readonly DataType[] = DATA_CATALOG;
const DAY_MS = 24 * 60 * 60 * 1000;

/** Modèles du schéma, lus dans la DMMF du client généré. */
const schemaFields = new Map(
    Prisma.dmmf.datamodel.models.map((model) => [model.name, new Set(model.fields.map((field) => field.name))]),
);

/**
 * LISTE D'ATTENTE. Tout modèle de `plannedModels` doit y figurer, avec son entrée et le lot qui le
 * crée : ils ne sont pas encore dans le schéma de cette branche.
 *
 * Consigne au merge : quand le modèle arrive dans `prisma/schema.prisma`, le test « aucun modèle
 * prévu n'existe déjà » échoue. Déplacer alors le nom de `plannedModels` vers `models` dans
 * `catalog.ts`, ajouter l'ancre de la durée (`retention.anchor`), puis retirer la ligne ci-dessous.
 */
const AWAITING_PARALLEL_LOTS: Readonly<Record<string, { readonly entry: string; readonly lot: string }>> = {};

function anchorsOf(entry: DataType): RetentionAnchor[] {
    const anchors: RetentionAnchor[] = [];
    if (entry.retention.anchor) anchors.push(entry.retention.anchor);
    for (const variant of entry.retention.variants ?? []) if (variant.anchor) anchors.push(variant.anchor);
    return anchors;
}

describe('catalogue : forme', () => {
    test('85 types : 69 en base (§2.1 à §2.6, 75 artefacts, 76-77 mémoire, 78-79 fournisseurs personnels et accords, 80-81 liens de téléchargement, 82 messages épinglés, 83 tableaux blancs personnels, 84-85 transcription des appels), 16 hors base (§2.7)', () => {
        expect(entries.length).toBe(85);
        // Refs 76-77 (L17-mem-api), 78-79 (L17-model+byok) 80-82 (recipe/main), 83 (tableaux blancs) et 84-85 (transcription des appels) : l'ordre du tableau n'est plus celui des refs.
        expect(entries.map((entry) => entry.ref).sort((a, b) => a - b)).toEqual(Array.from({ length: 85 }, (_, i) => i + 1));
        expect(entries.filter((entry) => entry.theme === 'outside').map((entry) => entry.ref)).toEqual(
            Array.from({ length: 16 }, (_, i) => i + 59),
        );
    });

    test('identifiants uniques', () => {
        const ids = entries.map((entry) => entry.id);
        expect(new Set(ids).size).toBe(ids.length);
    });

    test('chaque type a un libellé, une finalité et une phrase de durée', () => {
        for (const entry of entries) {
            expect(entry.label.trim(), entry.id).not.toBe('');
            expect(entry.purpose.trim(), entry.id).not.toBe('');
            expect(entry.retention.summary.trim(), entry.id).not.toBe('');
            expect(entry.protection.length, entry.id).toBeGreaterThan(0);
        }
    });

    test('un type sans table ni colonne est décrit hors base, et inversement', () => {
        for (const entry of entries) {
            const inDatabase = entry.models.length > 0 || (entry.columns?.length ?? 0) > 0 || (entry.plannedModels?.length ?? 0) > 0;
            if (entry.theme === 'outside') expect(entry.external, entry.id).toBeDefined();
            if (!inDatabase) expect(entry.external, `${entry.id} : ni table, ni colonne, ni lieu externe`).toBeDefined();
            if (entry.external) expect(entry.models.length, entry.id).toBe(0);
        }
    });
});

describe('catalogue : exhaustivité (DMMF)', () => {
    test('chaque modèle Prisma figure dans exactement une entrée', () => {
        const owners = new Map<string, string[]>();
        for (const entry of entries) {
            for (const model of entry.models) owners.set(model, [...(owners.get(model) ?? []), entry.id]);
        }
        const missing = [...schemaFields.keys()].filter((model) => !owners.has(model));
        const duplicated = [...owners].filter(([, ids]) => ids.length > 1).map(([model, ids]) => `${model} (${ids.join(', ')})`);
        expect(missing, 'modèles absents du catalogue : ajouter une entrée dans src/privacy/catalog.ts').toEqual([]);
        expect(duplicated, 'modèles rattachés à plusieurs entrées').toEqual([]);
    });

    test('aucune entrée ne pointe vers un modèle inexistant', () => {
        const unknown = entries.flatMap((entry) => entry.models.filter((model) => !schemaFields.has(model)).map((model) => `${entry.id} → ${model}`));
        expect(unknown).toEqual([]);
    });

    test("aucun modèle prévu n'existe déjà dans le schéma (sinon : le déplacer dans models)", () => {
        const arrived = entries.flatMap((entry) =>
            (entry.plannedModels ?? []).filter((model) => schemaFields.has(model)).map((model) => `${entry.id} → ${model}`),
        );
        expect(arrived, 'voir la consigne de AWAITING_PARALLEL_LOTS dans ce fichier').toEqual([]);
    });

    test("liste d'attente : chaque modèle attendu est prévu dans la bonne entrée", () => {
        for (const [model, { entry: entryId }] of Object.entries(AWAITING_PARALLEL_LOTS)) {
            const entry = entries.find((candidate) => candidate.id === entryId);
            expect(entry?.plannedModels ?? [], `${model} attendu dans ${entryId}`).toContain(model);
        }
    });

    test("liste d'attente : aucun modèle prévu hors de la liste", () => {
        const unlisted = entries.flatMap((entry) =>
            (entry.plannedModels ?? []).filter((model) => AWAITING_PARALLEL_LOTS[model]?.entry !== entry.id).map((model) => `${entry.id} → ${model}`),
        );
        expect(unlisted, "ajouter le modèle à AWAITING_PARALLEL_LOTS, avec son entrée et son lot").toEqual([]);
    });

    test('un modèle prévu ne figure que dans une entrée', () => {
        const planned = entries.flatMap((entry) => entry.plannedModels ?? []);
        expect(new Set(planned).size).toBe(planned.length);
    });

    test('colonnes et ancres désignent des champs existants', () => {
        const unknown: string[] = [];
        for (const entry of entries) {
            for (const column of entry.columns ?? []) {
                for (const field of column.fields) if (!schemaFields.get(column.model)?.has(field)) unknown.push(`${entry.id} → ${column.model}.${field}`);
            }
            for (const anchor of anchorsOf(entry)) {
                if (!schemaFields.get(anchor.model)?.has(anchor.field)) unknown.push(`${entry.id} → ${anchor.model}.${anchor.field}`);
            }
        }
        expect(unknown).toEqual([]);
    });

    test("une ancre porte sur une table de l'entrée", () => {
        for (const entry of entries) {
            const own = new Set<string>([...entry.models, ...(entry.columns ?? []).map((column) => column.model)]);
            for (const anchor of anchorsOf(entry)) expect(own.has(anchor.model), `${entry.id} → ${anchor.model}`).toBe(true);
        }
    });
});

describe('catalogue : durées', () => {
    test('minDays ≤ days ≤ maxDays', () => {
        for (const { id, retention } of entries) {
            if (retention.days !== undefined) expect(retention.days, id).toBeGreaterThanOrEqual(0);
            if (retention.minDays !== undefined && retention.days !== undefined) expect(retention.days, id).toBeGreaterThanOrEqual(retention.minDays);
            if (retention.maxDays !== undefined && retention.days !== undefined) expect(retention.days, id).toBeLessThanOrEqual(retention.maxDays);
            if (retention.minDays !== undefined && retention.maxDays !== undefined) expect(retention.minDays, id).toBeLessThanOrEqual(retention.maxDays);
        }
    });

    test("une durée décidée (decision renseignée) n'est jamais réglable par org (C2 §4)", () => {
        const overridableDecided = entries
            .filter((entry) => entry.retention.decision !== undefined && entry.retention.orgOverridable)
            .map((entry) => entry.id);
        expect(overridableDecided).toEqual([]);
        expect(entries.find((entry) => entry.id === 'notifications')?.retention.orgOverridable).toBe(false);
    });

    test("une durée « decided » porte sa décision et n'est jamais réglable", () => {
        for (const { id, retention } of entries.filter((entry) => entry.retention.kind === 'decided')) {
            expect(retention.decision, id).toBeDefined();
            expect(retention.days, id).toBeDefined();
            expect(retention.orgOverridable, id).toBe(false);
        }
    });

    test('une durée réglable par org est encadrée (fixed, min et max)', () => {
        for (const { id, retention } of entries.filter((entry) => entry.retention.orgOverridable)) {
            expect(retention.kind, id).toBe('fixed');
            expect(retention.minDays, id).toBeDefined();
            expect(retention.maxDays, id).toBeDefined();
        }
    });

    test('une durée fixe a une purge ; en base, une ancre (sauf table encore à créer)', () => {
        for (const entry of entries.filter((candidate) => candidate.retention.kind !== 'lifetime')) {
            expect(entry.retention.days, entry.id).toBeDefined();
            expect(entry.purgeJob, `${entry.id} : durée fixe sans purgeJob`).toBeDefined();
            if (entry.models.length > 0) expect(entry.retention.anchor, `${entry.id} : durée sans ancre`).toBeDefined();
        }
    });

    test('une durée « vie de X » dit de quoi elle dépend', () => {
        for (const { id, retention } of entries.filter((entry) => entry.retention.kind === 'lifetime')) {
            expect(retention.lifetimeOf, id).toBeDefined();
        }
    });

    test('états de purge cohérents', () => {
        for (const entry of entries) {
            if (entry.purgeStatus === 'running' || entry.purgeStatus === 'not_scheduled') expect(entry.purgeJob, entry.id).toBeDefined();
            if (entry.purgeStatus === 'planned') expect(entry.plannedModels?.length ?? 0, entry.id).toBeGreaterThan(0);
            if (entry.purgeStatus === 'outside') expect(entry.external, entry.id).toBeDefined();
        }
    });

    test('bornes et réglage par org figés', () => {
        const bounds = Object.fromEntries(
            entries
                .filter((entry) => entry.retention.minDays !== undefined || entry.retention.maxDays !== undefined || entry.retention.orgOverridable)
                .map((entry) => [entry.id, [entry.retention.minDays, entry.retention.maxDays, entry.retention.orgOverridable]]),
        );
        expect(bounds).toEqual({
            'content.messages': [30, undefined, false],
            'content.dm': [30, undefined, false],
            'content.files': [30, undefined, false],
            'content.tasks': [30, undefined, false],
            'content.taskEvents': [90, 1825, false],
            'calendar.events': [30, undefined, false],
            notifications: [35, 365, false],
            'ai.sessions': [30, undefined, false],
            'ai.actionPlans': [7, 365, true],
        });
    });

    test('durées décidées figées (PC22, PC29, PC48, PC64, PC65, PC68, PENDING_LEGAL)', () => {
        const frozen = Object.fromEntries(
            entries
                .filter((entry) => entry.retention.decision !== undefined || entry.retention.variants?.some((variant) => variant.decision !== undefined))
                .map((entry) => [
                    entry.id,
                    {
                        decision: entry.retention.decision,
                        days: entry.retention.days,
                        variants: (entry.retention.variants ?? []).map((variant) => [variant.decision, variant.days]),
                    },
                ]),
        );
        expect(frozen).toEqual({
            'account.profile': { decision: undefined, days: undefined, variants: [['PC64', 1095]] },
            'account.ban': { decision: undefined, days: undefined, variants: [['PENDING_LEGAL', 365]] },
            'content.messages': { decision: 'PC65', days: undefined, variants: [] },
            'content.dm': { decision: 'PC65', days: undefined, variants: [] },
            'content.files': { decision: 'PC65', days: undefined, variants: [] },
            'content.tasks': { decision: 'PC65', days: undefined, variants: [] },
            'content.taskEvents': { decision: 'PC68', days: 730, variants: [] },
            'calendar.events': { decision: 'PC65', days: undefined, variants: [] },
            'webhook.inbound': { decision: 'PC68', days: 7, variants: [['PC68', 30]] },
            'webhook.audit': { decision: 'PC68', days: 90, variants: [] },
            notifications: { decision: 'PC68', days: 35, variants: [['PC68', 180]] },
            'ai.sessions': { decision: 'PC65', days: undefined, variants: [] },
            'ai.sessionEvents': { decision: 'PC22', days: 90, variants: [] },
            'ai.envelopeEvents': { decision: 'PC29', days: 365, variants: [] },
            'ai.policyEvents': { decision: 'PC48', days: 365, variants: [] },
            'ai.memory': { decision: 'PC135', days: 365, variants: [] },
            'support.tickets': { decision: 'PC68', days: 365, variants: [] },
            'privacy.requests': { decision: 'PC68', days: 1095, variants: [] },
            'privacy.adminLog': { decision: 'PC68', days: 365, variants: [['PENDING_LEGAL', 1095]] },
            'ext.appLogs': { decision: 'PC68', days: 14, variants: [] },
            'ext.proxyLogs': { decision: 'PC68', days: 14, variants: [] },
            'ext.backups': { decision: 'PC68', days: 30, variants: [] },
        });
    });

    test('PC65 : contenus sans limite en v1, plancher de 30 j pour une future suppression par org', () => {
        for (const { id, retention } of entries.filter((entry) => entry.retention.decision === 'PC65')) {
            expect(retention.kind, id).toBe('lifetime');
            expect(retention.minDays, id).toBe(30);
            expect(retention.orgOverridable, id).toBe(false);
        }
    });

    test('notifications lues : readAt est l\'ancre (R1), updatedAt reste provisoire pour les lignes sans readAt', () => {
        const notifications = entries.find((entry) => entry.id === 'notifications');
        expect(notifications?.retention.anchor).toMatchObject({ model: 'Notification', field: 'readAt' });
        expect(notifications?.purgeStatus).toBe('running');
        expect(notifications?.notes?.some((note) => note.includes('updatedAt'))).toBe(true);
    });

    test('PC50 : évènements de suppression anticipée', () => {
        const expected: Readonly<Record<string, string>> = {
            'ai.authorizations': 'conversation supprimée',
            'calendar.grants': "compte de l'une des deux parties supprimé",
            'ai.policyEvents': 'organisation supprimée',
            'webhook.inbound': 'adresse IP et user-agent effacés',
        };
        for (const [id, event] of Object.entries(expected)) {
            const entry = entries.find((candidate) => candidate.id === id);
            expect(entry?.earlyDeletion.some((candidate) => candidate.includes(event)), id).toBe(true);
        }
        expect(entries.find((entry) => entry.id === 'ai.authorizations')?.earlyDeletion).toContain('compte supprimé');
        // R1 : ces trous sont comblés (cascade du schéma ou purge) ; seul le journal des politiques reste ouvert.
        const stillOpenForR1 = entries.filter((entry) => entry.gaps?.some((gap) => gap.lot === 'R1')).map((entry) => entry.id);
        expect(stillOpenForR1).toEqual(['org.invites', 'ai.inbox', 'ai.policyEvents']);
    });

    test('PC56 : le lien vers les objets créés part à la fin du plan', () => {
        const plans = entries.find((entry) => entry.id === 'ai.actionPlans');
        expect(plans?.earlyDeletion.some((event) => event.includes('PC56'))).toBe(true);
        expect(plans?.retention).toMatchObject({ days: 30, minDays: 7, maxDays: 365 });
    });

    test('les durées des purges existantes correspondent au catalogue', () => {
        const days = (id: string): number | undefined => entries.find((entry) => entry.id === id)?.retention.days;
        expect(INBOX_RETENTION_MS).toBe((days('ai.inbox') ?? -1) * DAY_MS);
        expect(SESSION_EVENT_RETENTION_MS).toBe((days('ai.sessionEvents') ?? -1) * DAY_MS);
        expect(THREAD_ENVELOPE_EVENT_RETENTION_MS).toBe((days('ai.envelopeEvents') ?? -1) * DAY_MS);
        expect(FEATURE_POLICY_EVENT_RETENTION_MS).toBe((days('ai.policyEvents') ?? -1) * DAY_MS);
        // Mémoire de l'agent : `expiresAt` est calculé à l'écriture avec cette durée, la purge lit `expiresAt`.
        expect(MEMORY_RETENTION_DAYS).toBe(days('ai.memory') ?? -1);
    });

    test('rien n\'est présenté comme relu par un juriste', () => {
        expect(entries.filter((entry) => entry.legalReviewed).map((entry) => entry.id)).toEqual([]);
    });
});

describe('catalogue : sous-traitants', () => {
    test('chaque prestataire public sert au moins un type', () => {
        const used = new Set(entries.flatMap((entry) => entry.processors));
        const unused = Object.values(PROCESSORS).filter((processor) => processor.publicListed && !used.has(processor.id)).map((processor) => processor.id);
        expect(unused).toEqual([]);
    });

    test('aucune localisation inventée : à valider par un juriste', () => {
        for (const processor of Object.values(PROCESSORS)) expect(processor.location, processor.id).toContain('[À VALIDER PAR UN JURISTE]');
    });

    test("plus aucun service d'avatars tiers : ni sous-traitant, ni appel dans le code (lot R7)", () => {
        expect(Object.keys(PROCESSORS)).not.toContain('ui_avatars');
        expect(entries.find((entry) => entry.id === 'ext.avatarService')?.processors).toEqual([]);
        for (const file of ['../services/notificationService.ts', '../services/emailBuilder.ts']) {
            expect(readFileSync(new URL(file, import.meta.url), 'utf8'), file).not.toContain('https://ui-avatars');
        }
    });
});
