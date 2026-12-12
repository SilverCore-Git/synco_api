import { describe, expect, test } from 'bun:test';
import { MAX_OPEN_BYTES_PER_USER, maxOpenBytesPerUser } from './storageQuota.js';

describe('maxOpenBytesPerUser', () => {
    test('un fichier de taille maximale (10 Gio) tient toujours seul', () => {
        expect(maxOpenBytesPerUser(10 * 1024 ** 3)).toBe(10n * 1024n ** 3n);
        expect(8n * 1024n ** 3n <= maxOpenBytesPerUser(10 * 1024 ** 3)).toBe(true);
    });

    test('limite de fichier basse : le plancher de 2 Gio reste', () => {
        expect(maxOpenBytesPerUser(1024 ** 3)).toBe(MAX_OPEN_BYTES_PER_USER);
    });
});
