import { describe, expect, test } from 'bun:test';
import { checkRenameKey } from './renameManifest.js';

const v3 = (manifest: string) => `v3:dWlk:d3JhcHBlZA==:${manifest}`;
const file = { originalName: 'Sans-titre(4).excalidraw', encryptedFileKey: v3('bTE=') };

describe('renommage d\'un fichier v3 (FC11)', () => {
    test('nouveau nom + manifeste rescellé : accepté', () => {
        expect(checkRenameKey(file, { originalName: 'schéma.excalidraw', encryptedFileKey: v3('bTI=') })).toEqual({ ok: true });
    });

    test('réparation (même nom, manifeste rescellé) : acceptée', () => {
        expect(checkRenameKey(file, { originalName: file.originalName, encryptedFileKey: v3('bTI=') }).ok).toBe(true);
    });

    test('nouveau nom sans manifeste (ancien client) : refusé', () => {
        expect(checkRenameKey(file, { originalName: 'schéma.excalidraw' }).ok).toBe(false);
    });

    test('déplacement seul ou nom inchangé sans manifeste : accepté', () => {
        expect(checkRenameKey(file, {}).ok).toBe(true);
        expect(checkRenameKey(file, { originalName: file.originalName }).ok).toBe(true);
    });

    test('DEK emballée ou fileUid changés : refusé', () => {
        expect(checkRenameKey(file, { originalName: 'b', encryptedFileKey: 'v3:dWlk:YXV0cmU=:bTI=' }).ok).toBe(false);
        expect(checkRenameKey(file, { originalName: 'b', encryptedFileKey: 'v3:YXV0cmU=:d3JhcHBlZA==:bTI=' }).ok).toBe(false);
    });

    test('clé malformée, sans nom, ou identique : refusé', () => {
        expect(checkRenameKey(file, { originalName: 'b', encryptedFileKey: `${v3('bTI=')}:x` }).ok).toBe(false);
        expect(checkRenameKey(file, { encryptedFileKey: v3('bTI=') }).ok).toBe(false);
        expect(checkRenameKey(file, { originalName: 'b', encryptedFileKey: file.encryptedFileKey }).ok).toBe(false);
    });

    test('fichier ancien format : pas de manifeste, renommage libre, clé refusée', () => {
        const legacy = { originalName: 'a.pdf', encryptedFileKey: 'aXZjdA==' };
        expect(checkRenameKey(legacy, { originalName: 'b.pdf' }).ok).toBe(true);
        expect(checkRenameKey(legacy, { originalName: 'b.pdf', encryptedFileKey: v3('bTI=') }).ok).toBe(false);
    });
});
