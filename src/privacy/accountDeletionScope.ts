import type { ModelName } from './catalogTypes.js';

/**
 * Sort de chaque colonne qui peut porter l'identifiant d'une personne quand son compte est effacé
 * (R2, C2 §9). Exhaustif : `accountDeletionScope.test.ts` lit la DMMF et échoue si une colonne qui
 * ressemble à un identifiant de personne n'est pas classée ici. Le test de suppression complet
 * (`accountDeletion.db.test.ts`) vérifie qu'après l'effacement, aucune colonne `erased` ne contient
 * plus l'identifiant.
 *
 * - `cascade` : la clé étrangère supprime la ligne (ou met la colonne à null) avec le compte ;
 *   avec `via`, la ligne part avec un parent qui, lui, part en cascade avec le compte ;
 * - `explicit` : pas de clé étrangère, `accountDeletion.ts` supprime ou vide ;
 * - `guard` : la suppression est refusée tant que la colonne vise la personne ;
 * - `kept` : gardée volontairement, avec sa raison (principe : dans le doute, on garde et on le dit) ;
 * - `not_subject` : la colonne ne contient pas d'identifiant de personne (type d'acteur).
 */
export type SubjectColumnFate =
    | { readonly fate: 'cascade' | 'explicit' | 'guard' }
    | { readonly fate: 'cascade'; readonly via: ModelName }
    | { readonly fate: 'kept'; readonly reason: string }
    | { readonly fate: 'not_subject'; readonly reason: string };

const cascade = { fate: 'cascade' } as const;
const explicit = { fate: 'explicit' } as const;
const via = (parent: ModelName): SubjectColumnFate => ({ fate: 'cascade', via: parent });
const kept = (reason: string): SubjectColumnFate => ({ fate: 'kept', reason });

const KEY_AUTHOR = "Auteur d'une copie de clé appartenant à une autre personne : sert à vérifier la signature de la copie (FC4) ; part avec la copie";
const STAFF_AUTHOR = "Auteur d'une action d'équipe sur la ligne d'une autre personne ; part avec la ligne";

export const SUBJECT_COLUMNS: Readonly<Partial<Record<ModelName, Readonly<Record<string, SubjectColumnFate>>>>> = {
    User: { bannedById: kept("Auteur du bannissement d'un autre compte ; effacé à la levée du bannissement") },
    PinResetRequest: { userId: cascade },
    UserDevice: { userId: cascade },
    PinRecovery: { userId: cascade },
    IdentityTransition: { userId: cascade },
    AccountRecovery: { userId: cascade },
    DeviceLinkRequest: { userId: cascade },
    UserPinSecret: { userId: cascade },
    AdminGrant: { userId: explicit, grantedBy: kept(STAFF_AUTHOR) },
    ModeratorGrant: { userId: cascade, grantedBy: kept(STAFF_AUTHOR) },
    PrivacyGrant: { userId: explicit, grantedBy: kept(STAFF_AUTHOR) },
    PrivacyAdminLog: { actorId: kept("Journal des actions de l'équipe (preuve de ce qu'elle a fait) : 1 an, 3 ans pour les ouvertures de fiche (C2 §6)") },
    PrivacyRequest: {
        subjectUserId: kept("Preuve de la réponse à la demande : gardée 3 ans après la clôture, sans clé étrangère (C2 §10) [À VALIDER PAR UN JURISTE]"),
        handledById: kept("Membre de l'équipe qui a traité la demande ; part avec la demande"),
        subjectAccessById: kept("Membre de l'équipe qui a ouvert la fiche ; part avec la demande"),
    },
    PrivacyExport: { userId: cascade },
    Organization: { ownerId: { fate: 'guard' }, bannedById: kept("Auteur du bannissement d'une organisation ; effacé à la levée") },
    OrgMember: { userId: cascade },
    OrgInvite: { creatorId: explicit },
    SpacePermission: { userId: explicit },
    FolderPermission: { userId: explicit },
    FilePermission: { userId: explicit },
    WorkSpace: {
        ownerId: kept("Espace partagé de l'organisation : il reste à ses membres ; l'identifiant ne désigne plus personne [À VÉRIFIER : transfert au propriétaire de l'org]"),
        membersId: explicit,
    },
    Category: { ownerId: kept("Catégorie partagée de l'organisation : même règle que l'espace"), membersId: explicit },
    Thread: { ownerId: kept("Salon partagé de l'organisation : même règle que l'espace"), membersId: explicit, writersId: explicit },
    ThreadInvite: { creatorId: explicit },
    ThreadKey: { userId: explicit, creatorId: kept(KEY_AUTHOR), envelopeResetBy: kept("Auteur de la réinitialisation d'une enveloppe de salon (Q21) ; part avec la copie") },
    OrgKey: { userId: cascade },
    // Rotation des clés (14 §9) : sans @relation, `accountDeletion.ts` vide ou supprime ; le maillon lui-même est gardé
    // (sans lui les membres restants perdraient l'historique).
    E2eeKeyRotation: { claimedBy: explicit },
    E2eeKeyRotationCopy: { userId: explicit },
    E2eeKeyChainLink: { createdBy: explicit },
    WorkspaceKey: { userId: cascade, creatorId: kept(KEY_AUTHOR) },
    // Le schéma lie la copie de clé aux deux participants (userOneId/userTwoId) : on garde la copie de
    // l'autre personne, donc l'identifiant de la personne effacée y reste (documenté dans le catalogue).
    DMConversationKey: {
        ownerId: cascade,
        userOneId: kept("Copie de l'AUTRE participant : ses fichiers envoyés en message privé restent chiffrés avec ; la supprimer les rendrait illisibles pour lui"),
        userTwoId: kept("Même règle que userOneId"),
        creatorId: kept(KEY_AUTHOR),
    },
    Message: { senderId: cascade, webhookCreatorId: explicit },
    MessageReaction: { userId: cascade },
    DMMessage: { recipientId: cascade, senderId: cascade },
    DMMessageReaction: { userId: cascade },
    StoredFile: { ownerId: cascade },
    CdnTransfer: { ownerId: cascade },
    Folder: { ownerId: kept("Dossier de l'organisation (sans clé étrangère vers la personne) : il reste à ses membres ; les fichiers de la personne partent en cascade") },
    Webhook: { creatorId: cascade },
    WebhookAuditLog: { userId: kept('Journal de sécurité des webhooks, colonne chiffrée (non filtrable) ; purgé à 90 jours (PC68)') },
    NotificationToken: { userId: cascade },
    Notification: { userId: cascade, senderId: cascade },
    Task: { creatorId: cascade },
    TaskEvent: { actorId: explicit, targetUserId: explicit },
    Tag: { creatorId: cascade },
    TaskFileLink: { addedById: cascade },
    TaskOrder: { userId: cascade },
    TodoList: { creatorId: cascade, assigneeId: cascade },
    EncryptedSearchIndex: { userId: cascade },
    AiChatSession: { userId: cascade },
    AiSessionKey: { userId: cascade, creatorId: kept(KEY_AUTHOR) },
    AiRuntime: {
        pairedById: kept("Admin qui a appairé le runtime de l'organisation ; part avec le runtime"),
        revokedById: kept("Admin qui a révoqué le runtime de l'organisation ; part avec le runtime"),
    },
    AiRuntimeDelegation: { userId: cascade },
    AiRuntimeDelegationEntry: { writtenBy: { fate: 'not_subject', reason: "'client' ou 'runtime'" } },
    AiSessionAuthorization: { userId: via('AiRuntimeDelegation') },
    AiConversationKey: { userId: explicit, creatorId: kept(KEY_AUTHOR) },
    AiChatSessionEvent: { actor: { fate: 'not_subject', reason: "Type d'acteur (api, runtime, client)" } },
    AiThreadEnvelopeEvent: {
        actor: { fate: 'not_subject', reason: "Type d'acteur" },
        actorId: kept('Journal de sécurité des clés de salons : 1 an (PC29, C2 §9)'),
    },
    AiActionPlan: { userId: via('AiChatSession') },
    AiFeaturePolicy: { updatedBy: kept("Dernier auteur du réglage de l'organisation ; remplacé à la prochaine modification") },
    AiFeaturePolicyMember: { userId: explicit },
    AiMemoryKey: { userId: explicit },
    AiMemoryEntry: { userId: explicit },
    AiMemoryCounter: { userId: explicit },
    AiMemoryPreference: { userId: explicit },
    AiFeatureOptIn: { userId: explicit },
    // L17-model+byok (07 §13, §14) : sans @relation vers User, effacés par deletePersonalProvidersOf (accountDeletion.ts)
    AiPersonalProvider: {
        userId: explicit,
        blockedBy: kept("Administrateur qui a bloqué la ligne d'un autre membre ; part avec la ligne"),
    },
    AiModelGrant: { userId: explicit },
    AiFeaturePolicyEvent: {
        actorId: kept("Journal des politiques d'organisation : 1 an (PC48, C2 §9)"),
        userId: kept("Journal des politiques d'organisation : 1 an (PC48, C2 §9)"),
    },
    CalendarEvent: { creatorId: cascade, createdByDelegateId: cascade },
    EventAttendee: { userId: cascade },
    EventReminder: { userId: cascade },
    CalendarAccessGrant: { ownerId: cascade, granteeId: cascade },
    ExternalCalendarOAuthState: { userId: explicit },
    ExternalCalendarConnection: { userId: cascade },
    AgendaFeedToken: { userId: cascade },
    ActivityReport: { userId: cascade },
    SupportStaffKeyShare: { userId: cascade, createdBy: kept(STAFF_AUTHOR) },
    SupportTicket: { creatorId: cascade, assigneeId: cascade },
    SupportTicketKey: { userId: via('SupportTicket'), creatorId: kept(KEY_AUTHOR) },
    SupportMessage: { senderId: cascade },
    SupportMessageReaction: { userId: cascade },
    SupportTicketEvent: { actorId: kept("Journal du ticket d'une autre personne ; part avec le ticket (clôture + 1 an)") },
    SupportTag: { createdBy: kept(STAFF_AUTHOR) },
};

/**
 * Colonnes candidates, repérées par leur nom dans la DMMF. Le test d'exhaustivité échoue si l'une
 * d'elles n'est pas classée ci-dessus.
 */
export const SUBJECT_COLUMN_NAME =
    /^(userId|.*UserId|.*(user|actor|creator|owner|sender|recipient|members|writers|assignee|grantee|addedBy|pairedBy|revokedBy|grantedBy|createdBy|updatedBy|writtenBy|envelopeResetBy|bannedBy|userOne|userTwo|Delegate)(Id|Ids)?)$/i;
