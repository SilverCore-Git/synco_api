/**
 * Types partagés entre les collecteurs, le rendu et le poller.
 *
 * Un collecteur ne rend jamais du HTML : il rend des données neutres que le
 * moteur de rendu met en forme selon le `displayMode` choisi par
 * l'utilisateur. C'est ce qui permet à la même section d'être affichée en
 * liste détaillée, en liste compacte ou en simple compteur sans dupliquer la
 * logique de collecte.
 */

import type { ActivityReportSectionType, ActivityReportDisplayMode } from '@prisma/client';
import type { Tone } from '../emailLayout.js';

/** Ce sur quoi porte un rapport : une organisation, ou un espace précis dedans. */
export interface ReportScope {
    orgId: string;
    /** Nul = toute l'organisation. */
    spaceId?: string | null;
}

/** Période couverte par l'envoi en cours. */
export interface ReportWindow {
    start: Date;
    end: Date;
}

/** Puce colorée sous le titre d'un élément (échéance, liste, statut). */
export interface ItemBadge {
    text: string;
    tone?: Tone;
}

/**
 * Bloc affiché à gauche de l'élément — c'est lui qui donne aux lignes leur
 * allure de composant plutôt que de liste à puces.
 *  - `date` : quantième au-dessus du mois, pour les échéances et événements
 *  - `token` : trois ou quatre lettres dans une pastille, pour un type de fichier
 *  - `initials` : initiales d'une personne
 */
export interface ItemLeading {
    kind: 'date' | 'token' | 'initials';
    primary: string;
    secondary?: string;
    tone?: Tone;
}

/** Une ligne affichable dans une section. */
export interface SectionItem {
    /** Texte principal — titre de tâche, nom de fichier, intitulé d'événement. */
    label: string;
    /** Précision secondaire, reprise telle quelle dans la version texte. */
    meta?: string;
    badges?: ItemBadge[];
    leading?: ItemLeading;
    /** Couleur du liseré gauche de la carte. */
    accent?: Tone;
    /** Route applicative, transformée en lien absolu au rendu. */
    route?: string;
}

/** Ligne « clé : valeur » pour les sections qui comptent plutôt qu'elles n'énumèrent. */
export interface SectionCount {
    label: string;
    value: number;
}

export interface SectionResult {
    items: SectionItem[];
    counts: SectionCount[];
    /**
     * Total réel avant application de `itemLimit` — `items.length` ne suffit
     * pas à écrire « et 7 autres ».
     */
    total: number;
}

export function emptySection(): SectionResult {
    return { items: [], counts: [], total: 0 };
}

/**
 * Une section répond soit à « ce qui s'est passé depuis la dernière fois »
 * (PERIOD), soit à « où en est-on maintenant » (STATE).
 *
 * La distinction n'est pas cosmétique : un rapport ne contenant que des
 * sections STATE n'est jamais vide, donc la règle « ne rien envoyer si vide »
 * ne se déclenchera jamais pour lui. L'interface doit le signaler, sinon un
 * rapport horaire « tâches en retard » envoie 24 e-mails identiques par jour.
 */
export type SectionNature = 'PERIOD' | 'STATE';

export const SECTION_NATURE: Record<ActivityReportSectionType, SectionNature> = {
    TASKS_ASSIGNED: 'PERIOD',
    TASKS_COMPLETED: 'PERIOD',
    TASKS_OVERDUE: 'STATE',
    TASKS_DUE_SOON: 'STATE',
    TASKS_STATUS_CHANGED: 'PERIOD',
    EVENTS_UPCOMING: 'STATE',
    EVENTS_NEW_INVITES: 'PERIOD',
    EVENTS_PENDING_RSVP: 'STATE',
    FILES_ADDED: 'PERIOD',
    MESSAGE_ACTIVITY: 'PERIOD',
    MENTIONS: 'PERIOD',
    MISSED_CALLS: 'PERIOD',
    TAG_ACTIVITY: 'PERIOD',
};

/** Libellé par défaut, remplacé par `customTitle` quand l'utilisateur en pose un. */
export const SECTION_LABEL: Record<ActivityReportSectionType, string> = {
    TASKS_ASSIGNED: 'Nouvelles tâches assignées',
    TASKS_COMPLETED: 'Tâches terminées',
    TASKS_OVERDUE: 'Tâches en retard',
    TASKS_DUE_SOON: 'Échéances à venir',
    TASKS_STATUS_CHANGED: 'Changements de statut',
    EVENTS_UPCOMING: 'Événements à venir',
    EVENTS_NEW_INVITES: 'Nouvelles invitations',
    EVENTS_PENDING_RSVP: 'Invitations sans réponse',
    FILES_ADDED: 'Fichiers ajoutés',
    MESSAGE_ACTIVITY: 'Activité des salons',
    MENTIONS: 'Vos mentions',
    MISSED_CALLS: 'Appels manqués',
    TAG_ACTIVITY: 'Activité par tag',
};

/** Contexte passé à chaque collecteur. */
export interface CollectContext {
    userId: string;
    scope: ReportScope;
    window: ReportWindow;
    displayMode: ActivityReportDisplayMode;
    /** Nombre maximum d'éléments à rendre ; le total réel reste dans `total`. */
    itemLimit: number;
    filters: Record<string, unknown>;
}
