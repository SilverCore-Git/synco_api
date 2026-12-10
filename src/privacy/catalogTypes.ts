import type { Prisma } from '@prisma/client';

/**
 * Format du catalogue des données personnelles (conception C2 §4, PC49, PC50).
 *
 * Le catalogue ne décrit que des MÉTADONNÉES : aucun contenu, aucune personne. Il est la seule
 * source des durées, des purges, du tableau de bord admin, de la page « Mes données » et de la
 * page RGPD publique (`bun run privacy:page`).
 *
 * Tout ce qui relève du droit (bases légales, durées « preuve », transferts, rôle de Synco) est une
 * PROPOSITION tant que `legalReviewed` vaut `false` : [À VALIDER PAR UN JURISTE].
 */

/** Nom d'un modèle Prisma (union générée, vérifiée par le test d'exhaustivité). */
export type ModelName = Prisma.ModelName;

/** Proposition de base légale (art. 6 RGPD) : [À VALIDER PAR UN JURISTE] tant que non relue. */
export type LegalBasis = 'contract' | 'legitimate_interest' | 'consent' | 'legal_obligation';

/** C : en clair en base ; S : chiffré au repos, lisible par Synco ; E : bout en bout, illisible. */
export type Protection = 'clear' | 'server_encrypted' | 'e2ee';

/** D : directe (nom, e-mail, IP) ; P : pseudonyme (identifiant) ; — : aucune. */
export type PersonalData = 'direct' | 'pseudonymous' | 'none';

/** Thèmes de C2 §2 : regroupement de la page publique et du tableau de bord. */
export type DataTheme =
    | 'account'
    | 'org'
    | 'content'
    | 'notifications'
    | 'ai'
    | 'support'
    | 'outside';

/**
 * Décisions de `suivi.md` qui fixent une durée ou une règle. `PENDING_LEGAL` : durée proposée par C2,
 * couverte par aucune décision, [À VALIDER PAR UN JURISTE] ; elle est figée par le test comme les
 * autres, pour qu'aucun changement ne passe inaperçu.
 */
export type DecisionId = 'PC22' | 'PC29' | 'PC48' | 'PC56' | 'PC64' | 'PC65' | 'PC66' | 'PC68' | 'PC135' | 'PC172' | 'PENDING_LEGAL';

/**
 * État de la purge (colonne « Purge » de C2 §2) :
 * - `running` : elle existe et tourne ;
 * - `not_scheduled` : elle existe dans le code, rien ne la lance ;
 * - `missing` : à écrire (lot R1, ou R9 pour l'exploitation) ;
 * - `planned` : la table n'existe pas encore, la purge viendra avec elle ;
 * - `cascade` : la ligne disparaît avec son parent ;
 * - `on_event` : supprimée par un évènement métier (départ, révocation…), sans échéance ;
 * - `outside` : hors de nos serveurs (fournisseur, org, appareil).
 */
export type PurgeStatus = 'running' | 'not_scheduled' | 'missing' | 'planned' | 'cascade' | 'on_event' | 'outside';

/** Ce que l'export (art. 15 et 20) remettra pour ce type (lot R4). */
export type ExportMode = 'full' | 'ciphertext_and_metadata' | 'metadata' | 'none';

/** Ce dont dépend une durée « vie de X ». */
export type LifetimeOf =
    | 'account'
    | 'org'
    | 'container'
    | 'membership'
    | 'role'
    | 'device'
    | 'connection'
    | 'setting'
    | 'ban'
    | 'provider_contract'
    | 'user_device';

/** Champ de référence d'une durée : la donnée part `days` jours après `model.field`. */
export interface RetentionAnchor {
    readonly model: ModelName;
    readonly field: string;
    /** Condition en clair, pour l'affichage (« lue », « traité »…), jamais un filtre exécuté ici. */
    readonly when?: string;
}

/** Durée secondaire d'un même type (« non lues : 180 j », « en échec : 30 j »). */
export interface RetentionVariant {
    readonly when: string;
    readonly days: number;
    readonly anchor?: RetentionAnchor;
    readonly decision?: DecisionId;
}

export interface RetentionRule {
    /**
     * - `fixed` : durée en jours, réglable dans [minDays, maxDays] si `orgOverridable` ;
     * - une `decision` (PC68 et autres) fige la durée : `orgOverridable` vaut alors `false`
     *   (C2 §4), quel que soit `kind`. `minDays`/`maxDays` restent les bornes d'une éventuelle
     *   décision future, sans effet tant que la durée est décidée ;
     * - `decided` : durée figée par une décision (`decision`), jamais réglable ;
     * - `lifetime` : la donnée vit tant que `lifetimeOf` existe.
     */
    readonly kind: 'fixed' | 'decided' | 'lifetime';
    readonly days?: number;
    /**
     * Plancher d'un réglage par org. Pour un type `lifetime` (contenus, PC65), c'est le minimum
     * d'une future suppression automatique par org (lot ultérieur) : rien n'est réglable en v1.
     */
    readonly minDays?: number;
    readonly maxDays?: number;
    readonly orgOverridable: boolean;
    readonly anchor?: RetentionAnchor;
    readonly lifetimeOf?: LifetimeOf;
    readonly decision?: DecisionId;
    readonly variants?: readonly RetentionVariant[];
    /** Phrase publique (« Lues : 35 jours · non lues : 180 jours »). */
    readonly summary: string;
}

/** Colonnes d'un modèle déjà rattaché à un autre type (ex. réglages dans `User.data`). */
export interface ColumnRef {
    readonly model: ModelName;
    readonly fields: readonly string[];
}

/** Données hors de la base Synco. */
export interface ExternalLocation {
    readonly where: string;
    readonly owner: 'synco' | 'org' | 'provider' | 'user';
}

/** Trou connu (C2 §3), avec le lot qui le comble. */
export interface KnownGap {
    readonly text: string;
    readonly lot: string;
    /** Modèle concerné, quand le trou est une absence de cascade. */
    readonly model?: ModelName;
}

export type ProcessorId =
    | 'keycloak'
    | 'smtp'
    | 'fcm'
    | 'apns'
    | 'openai'
    | 'mistral'
    | 'gemini'
    | 'anthropic'
    | 'google_calendar'
    | 'livekit'
    | 'cdn'
    | 'keyguard'
    /** Service de recherche web de Synco AI, choisi par l'org et configuré dans son runtime (L15-web, PC91). */
    | 'web_search';

export interface Processor {
    readonly id: ProcessorId;
    readonly name: string;
    readonly purpose: string;
    readonly receives: string;
    /** Localisation et garanties : [À VALIDER PAR UN JURISTE] tant qu'aucune information vérifiée. */
    readonly location: string;
    /** `false` pour un composant de Synco (CDN, keyguard) : absent du tableau « Avec qui nous partageons ». */
    readonly publicListed: boolean;
}

export interface DataType {
    readonly id: string;
    /** Numéro de la ligne dans C2 §2 (1 à 74). */
    readonly ref: number;
    readonly theme: DataTheme;
    /** Libellé et finalité en français simple, affichés tels quels. */
    readonly label: string;
    readonly purpose: string;
    /** Tables possédées par ce type : chaque modèle Prisma figure dans exactement une entrée. */
    readonly models: readonly ModelName[];
    /** Tables prévues par un lot et pas encore dans le schéma (voir le test d'exhaustivité). */
    readonly plannedModels?: readonly string[];
    /** Colonnes d'un modèle possédé par un autre type. */
    readonly columns?: readonly ColumnRef[];
    readonly external?: ExternalLocation;
    readonly personal: PersonalData;
    readonly protection: readonly Protection[];
    readonly legalBasis: LegalBasis;
    readonly legalReviewed: boolean;
    readonly retention: RetentionRule;
    /** Évènements de suppression anticipée (PC50) : on supprime dès que ce n'est plus utile. */
    readonly earlyDeletion: readonly string[];
    readonly purgeJob?: string;
    readonly purgeStatus: PurgeStatus;
    /** Suppression explicite dans le code quand il n'y a pas de cascade (« users.ts : DELETE /me »). */
    readonly deletedBy?: readonly string[];
    readonly processors: readonly ProcessorId[];
    readonly export: ExportMode;
    readonly gaps?: readonly KnownGap[];
    /** Points [À VÉRIFIER] ou [À VALIDER PAR UN JURISTE] propres au type. */
    readonly notes?: readonly string[];
}
