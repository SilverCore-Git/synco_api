/**
 * Renommage d'un fichier au format v3 (audit FC11, synco_app fileKeyV3.ts). Le nom du fichier est
 * aussi scellé dans le manifeste chiffré de `encryptedFileKey` (dernier segment de
 * "v3:<fileUid>:<DEK emballée>:<manifeste>") ; le téléchargement refuse un fichier dont le
 * manifeste ne porte pas le nom de l'enregistrement. Un renommage doit donc fournir le manifeste
 * rescellé par le client, et seul ce segment peut changer : la DEK et le fileUid restent ceux du contenu.
 */

const V3_PREFIX = 'v3:';

const isV3 = (key: string) => key.startsWith(V3_PREFIX);
/** "v3:<fileUid>:<DEK emballée>:" — tout sauf le manifeste. */
const v3Head = (key: string) => key.slice(0, key.lastIndexOf(':') + 1);

export type RenameKeyCheck = { ok: true } | { ok: false; status: 400; error: string };

export function checkRenameKey(
    current: { originalName: string; encryptedFileKey: string },
    update: { originalName?: string; encryptedFileKey?: string },
): RenameKeyCheck {
    const next = update.encryptedFileKey;
    if (next === undefined) {
        if (update.originalName !== undefined && update.originalName !== current.originalName && isV3(current.encryptedFileKey)) {
            return { ok: false, status: 400, error: 'Ce fichier ne peut être renommé que par une version à jour de Synco.' };
        }
        return { ok: true };
    }
    if (update.originalName === undefined || !isV3(current.encryptedFileKey) || !isV3(next)
        || next.split(':').length !== 4 || v3Head(next) !== v3Head(current.encryptedFileKey) || next === current.encryptedFileKey) {
        return { ok: false, status: 400, error: 'Invalid update payload' };
    }
    return { ok: true };
}
