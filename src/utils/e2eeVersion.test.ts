import { describe, expect, test } from 'bun:test';
import { e2eeVersionOf } from './e2eeVersion.js';
import { readFileSync } from 'fs';

const vectors: { cases: { name: string; pinSalt: string | null; publicKey: unknown; publicSignKey: unknown; expected: string }[] } = JSON.parse(
    readFileSync(new URL('../../tests/vectors/e2ee-version/e2ee-version.json', import.meta.url), 'utf8'),
);

describe('e2eeVersionOf (D9) : cas partagés avec synco_app', () => {
    for (const c of vectors.cases) {
        test(c.name, () => {
            expect(e2eeVersionOf(c.pinSalt, c.publicKey, c.publicSignKey)).toBe(c.expected as ReturnType<typeof e2eeVersionOf>);
        });
    }
});
