import { describe, expect, test } from 'bun:test';
import { Prisma } from '@prisma/client';
import { SUBJECT_COLUMNS, SUBJECT_COLUMN_NAME } from './accountDeletionScope.js';

/** R2 : chaque colonne qui peut porter un identifiant de personne a un sort déclaré, et il est vrai. */
const models = Prisma.dmmf.datamodel.models;
const scoped = (model: string): Readonly<Record<string, unknown>> => (SUBJECT_COLUMNS as Record<string, Record<string, unknown>>)[model] ?? {};

describe("effacement du compte : sort des colonnes d'identifiant", () => {
    test('toute colonne candidate de la DMMF est classée', () => {
        const missing = models.flatMap((model) => model.fields
            .filter((field) => field.kind === 'scalar' && field.type === 'String' && SUBJECT_COLUMN_NAME.test(field.name))
            .filter((field) => !(field.name in scoped(model.name)))
            .map((field) => `${model.name}.${field.name}`));
        expect(missing).toEqual([]);
    });

    test('aucune colonne classée n’a disparu du schéma', () => {
        const unknown = Object.entries(SUBJECT_COLUMNS).flatMap(([model, columns]) => {
            const fields = new Set(models.find((m) => m.name === model)?.fields.map((field) => field.name) ?? []);
            return Object.keys(columns ?? {}).filter((column) => !fields.has(column)).map((column) => `${model}.${column}`);
        });
        expect(unknown).toEqual([]);
    });

    test('« cascade » directe = clé étrangère vers User en Cascade (ou SetNull pour une colonne facultative)', () => {
        const wrong = Object.entries(SUBJECT_COLUMNS).flatMap(([model, columns]) => Object.entries(columns ?? {}).flatMap(([column, fate]) => {
            if (fate.fate !== 'cascade' || 'via' in fate) return [];
            const relation = models.find((m) => m.name === model)?.fields
                .find((field) => field.kind === 'object' && field.type === 'User' && (field.relationFromFields ?? []).includes(column));
            const onDelete = relation?.relationOnDelete ?? (relation && !relation.isRequired ? 'SetNull' : undefined);
            return onDelete === 'Cascade' || onDelete === 'SetNull' ? [] : [`${model}.${column} (${onDelete ?? 'sans clé étrangère'})`];
        }));
        expect(wrong).toEqual([]);
    });

    test('« cascade via » : le parent est relié en Cascade et part lui-même avec le compte', () => {
        const wrong = Object.entries(SUBJECT_COLUMNS).flatMap(([model, columns]) => Object.entries(columns ?? {}).flatMap(([column, fate]) => {
            if (fate.fate !== 'cascade' || !('via' in fate)) return [];
            const relation = models.find((m) => m.name === model)?.fields.find((field) => field.kind === 'object' && field.type === fate.via);
            const parentFate = Object.values(scoped(fate.via)).some((f) => (f as { fate: string }).fate === 'cascade');
            return relation?.relationOnDelete === 'Cascade' && parentFate ? [] : [`${model}.${column} via ${fate.via}`];
        }));
        expect(wrong).toEqual([]);
    });

    test('chaque colonne gardée a une raison', () => {
        for (const columns of Object.values(SUBJECT_COLUMNS)) {
            for (const fate of Object.values(columns ?? {})) {
                if (fate.fate === 'kept' || fate.fate === 'not_subject') expect(fate.reason.length).toBeGreaterThan(10);
            }
        }
    });
});
