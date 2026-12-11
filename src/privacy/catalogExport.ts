import { DATA_CATALOG, THEMES } from './catalog.js';
import type { DataTheme, DataType, PersonalData, Processor, Protection } from './catalogTypes.js';
import { PROCESSORS } from './processors.js';
import { legalBasisText, TO_VALIDATE } from './publicPage.js';

/**
 * Exports JSON du catalogue pour `GET /api/admin/privacy/catalog` (C2 §4, §6). Métadonnées
 * seulement : aucun accès à la base, aucun contenu, aucune personne.
 */

/**
 * Entrée vue par un simple admin : sans `notes` ni `gaps`, qui décrivent des failles connues. Ils ne
 * seront exposés qu'au rôle « référent données » (PrivacyGrant, PC67, lots R3/R4).
 */
export type AdminDataType = Omit<DataType, 'notes' | 'gaps'>;

export function withoutInternalFindings(entry: DataType): AdminDataType {
    const { notes: _notes, gaps: _gaps, ...rest } = entry;
    return rest;
}

export interface CatalogPayload {
    readonly format: 'catalog';
    readonly count: { readonly total: number; readonly inDatabase: number; readonly outside: number };
    readonly themes: Readonly<Record<DataTheme, string>>;
    readonly processors: readonly Processor[];
    readonly dataTypes: readonly (AdminDataType | DataType)[];
}

export function buildCatalogPayload(catalog: readonly DataType[] = DATA_CATALOG, options: { includeFindings?: boolean } = {}): CatalogPayload {
    const outside = catalog.filter((entry) => entry.theme === 'outside').length;
    return {
        format: 'catalog',
        count: { total: catalog.length, inDatabase: catalog.length - outside, outside },
        themes: THEMES,
        processors: Object.values(PROCESSORS),
        dataTypes: options.includeFindings ? [...catalog] : catalog.map(withoutInternalFindings),
    };
}

const PERSONAL_LABEL: Readonly<Record<PersonalData, string>> = {
    direct: 'directe (nom, e-mail, adresse IP)',
    pseudonymous: 'pseudonyme (identifiant)',
    none: 'aucune',
};

const PROTECTION_LABEL: Readonly<Record<Protection, string>> = {
    clear: 'en clair en base',
    server_encrypted: 'chiffré au repos, lisible par Synco',
    e2ee: 'chiffré de bout en bout, illisible par Synco',
};

export interface RegisterRow {
    readonly dataTypeId: string;
    readonly processing: string;
    readonly purpose: string;
    readonly legalBasis: string;
    readonly personalData: string;
    readonly recipients: readonly string[];
    readonly transfersOutsideEu: string;
    readonly retention: string;
    readonly securityMeasures: readonly string[];
}

export interface RegisterPayload {
    readonly format: 'register';
    /**
     * Champs d'entreprise (C2 §4 : viendront d'un fichier de configuration, pas du code). Rien n'est
     * inventé : ils restent [À VALIDER PAR UN JURISTE] tant que ce fichier n'existe pas.
     */
    readonly controller: string;
    readonly dataProtectionOfficer: string;
    readonly rows: readonly RegisterRow[];
}

/** Registre des activités de traitement (art. 30), une ligne par type contenant une donnée personnelle. */
export function buildRegister(catalog: readonly DataType[] = DATA_CATALOG): RegisterPayload {
    return {
        format: 'register',
        controller: TO_VALIDATE,
        dataProtectionOfficer: TO_VALIDATE,
        rows: catalog
            .filter((entry) => entry.personal !== 'none')
            .map((entry) => ({
                dataTypeId: entry.id,
                processing: entry.label,
                purpose: entry.purpose,
                legalBasis: legalBasisText(entry),
                personalData: PERSONAL_LABEL[entry.personal],
                recipients: entry.processors.map((id) => PROCESSORS[id].name),
                transfersOutsideEu: TO_VALIDATE,
                retention: entry.retention.summary,
                securityMeasures: entry.protection.map((protection) => PROTECTION_LABEL[protection]),
            })),
    };
}
