import type { ModelName } from './catalogTypes.js';

/**
 * Sort de chaque colonne qui peut porter l'identifiant d'une personne quand son compte est effacé
 * (R2, C2 §9). Exhaustif : `accountDeletionScope.test.ts` lit la DMMF et échoue si une colonne qui
 * ressemble à un identifiant de personne n'est pas classée ici. Le test de suppression complet
 * (`accountDeletion.db.test.ts`) vérifie qu'après l'effacement, aucune colonne `erased` ne contient
 * plus l'identifiant.
 *
 * La ligne `users` n'est jamais supprimée (fiche anonyme qui reste l'auteur des contenus
 * d'organisation) : les clés étrangères vers User ne suppriment donc plus rien d'elles-mêmes.
 *
 * - `explicit` : `accountDeletion.ts` supprime la ligne ou vide la colonne ;
 * - `cascade` (toujours avec `via`) : la ligne part avec un parent que le service supprime ;
 * - `guard` : la suppression est refusée tant que la colonne vise la personne ;
 * - `kept` : gardée volontairement, avec sa raison (principe : dans le doute, on garde et on le dit) ;
 *   avec `owned`, c'est un contenu de la personne dans une organisation (ses messages, fichiers,
 *   tâches...) : il reste attaché à la fiche anonyme, et compte dans son export tant qu'elle existe ;
 * - `not_subject` : la colonne ne contient pas d'identifiant de personne (type d'acteur).
 */
export type SubjectColumnFate =
    | { readonly fate: 'explicit' | 'guard' }
    | { readonly fate: 'cascade'; readonly via: ModelName }
    /** `owned` : la ligne reste à l'effacement mais elle est à la personne (inventaire, export : `subjectData.ts`). */
    | { readonly fate: 'kept'; readonly reason: string; readonly owned?: true }
    | { readonly fate: 'not_subject'; readonly reason: string };

const explicit = { fate: 'explicit' } as const;
const via = (parent: ModelName): SubjectColumnFate => ({ fate: 'cascade', via: parent });
const ORG_CONTENT = "Contenu de l'organisation, partagé avec ses autres membres : il reste, attribué à la fiche anonyme « Utilisateur supprimé »";
const kept = (reason: string): SubjectColumnFate => ({ fate: 'kept', reason });
/** Contenu de la personne gardé à l'effacement (attribué à la fiche anonyme) : il reste dans son export tant qu'elle existe. */
const owned = (reason: string = ORG_CONTENT): SubjectColumnFate => ({ fate: 'kept', reason, owned: true });

const KEY_AUTHOR = "Auteur d'une copie de clé appartenant à une autre personne : sert à vérifier la signature de la copie (FC4) ; part avec la copie";
const STAFF_AUTHOR = "Auteur d'une action d'équipe sur la ligne d'une autre personne ; part avec la ligne";

export const SUBJECT_COLUMNS: Readonly<Partial<Record<ModelName, Readonly<Record<string, SubjectColumnFate>>>>> = {
    User: { bannedById: kept("Auteur du bannissement d'un autre compte ; effacé à la levée du bannissement") },
    PinResetRequest: { userId: explicit },
    UserDevice: { userId: explicit },
    PinRecovery: { userId: explicit },
    IdentityTransition: { userId: explicit },
    MessageKeyCertificate: { userId: explicit },
    AccountRecovery: { userId: explicit },
    DeviceLinkRequest: { userId: explicit },
    UserPinSecret: { userId: explicit },
    AdminGrant: { userId: explicit, grantedBy: kept(STAFF_AUTHOR) },
    ModeratorGrant: { userId: explicit, grantedBy: kept(STAFF_AUTHOR) },
    PrivacyGrant: { userId: explicit, grantedBy: kept(STAFF_AUTHOR) },
    PrivacyAdminLog: { actorId: kept("Journal des actions de l'équipe (preuve de ce qu'elle a fait) : 1 an, 3 ans pour les ouvertures de fiche (C2 §6)") },
    PrivacyRequest: {
        subjectUserId: kept("Preuve de la réponse à la demande : gardée 3 ans après la clôture, sans clé étrangère (C2 §10) [À VALIDER PAR UN JURISTE]"),
        handledById: kept("Membre de l'équipe qui a traité la demande ; part avec la demande"),
        subjectAccessById: kept("Membre de l'équipe qui a ouvert la fiche ; part avec la demande"),
    },
    PrivacyExport: { userId: explicit },
    Organization: { ownerId: { fate: 'guard' }, bannedById: kept("Auteur du bannissement d'une organisation ; effacé à la levée") },
    OrgMember: { userId: explicit },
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
    ThreadKeyRequest: { requesterId: explicit },
    OrgKey: { userId: explicit },
    // Rotation des clés (14 §9) : sans @relation, `accountDeletion.ts` vide ou supprime ; le maillon lui-même est gardé
    // (sans lui les membres restants perdraient l'historique).
    E2eeKeyRotation: { claimedBy: explicit },
    E2eeKeyRotationCopy: { userId: explicit },
    E2eeKeyChainLink: { createdBy: explicit },
    WorkspaceKey: { userId: explicit, creatorId: kept(KEY_AUTHOR) },
    // Le schéma lie la copie de clé aux deux participants (userOneId/userTwoId) : on garde la copie de
    // l'autre personne, donc l'identifiant de la personne effacée y reste (documenté dans le catalogue).
    DMConversationKey: {
        ownerId: explicit,
        userOneId: kept("Copie de l'AUTRE participant : ses fichiers envoyés en message privé restent chiffrés avec ; la supprimer les rendrait illisibles pour lui"),
        userTwoId: kept("Même règle que userOneId"),
        creatorId: kept(KEY_AUTHOR),
    },
    Message: { senderId: owned(), webhookCreatorId: explicit },
    MessageReaction: { userId: owned() },
    // Notes perso (messages à soi-même) supprimées par l'étape `selfNotes` ; les échanges avec un autre membre restent.
    DMMessage: { recipientId: owned("Message privé échangé avec un autre membre : il reste à cette personne"), senderId: owned("Même règle que recipientId") },
    DMMessageReaction: { userId: owned("Réaction sur un message privé échangé avec un autre membre : reste avec le message") },
    // Pièces jointes des notes perso supprimées par l'étape `selfNotes`.
    StoredFile: { ownerId: owned() },
    CdnTransfer: { ownerId: explicit },
    Folder: { ownerId: kept("Dossier de l'organisation (sans clé étrangère vers la personne) : il reste à ses membres, comme les fichiers de la personne") },
    Webhook: { creatorId: owned() },
    WebhookAuditLog: { userId: kept('Journal de sécurité des webhooks, colonne chiffrée (non filtrable) ; purgé à 90 jours (PC68)') },
    NotificationToken: { userId: explicit },
    Notification: { userId: explicit, senderId: explicit },
    Task: { creatorId: owned() },
    TaskEvent: { actorId: explicit, targetUserId: explicit },
    Tag: { creatorId: owned() },
    TaskFileLink: { addedById: owned() },
    TaskOrder: { userId: explicit },
    TodoList: { creatorId: owned(), assigneeId: explicit },
    EncryptedSearchIndex: { userId: explicit },
    AiChatSession: { userId: explicit },
    AiSessionKey: { userId: explicit, creatorId: kept(KEY_AUTHOR) },
    AiRuntime: {
        pairedById: kept("Admin qui a appairé le runtime de l'organisation ; part avec le runtime"),
        revokedById: kept("Admin qui a révoqué le runtime de l'organisation ; part avec le runtime"),
    },
    AiRuntimeDelegation: { userId: explicit },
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
    Whiteboard: { userId: explicit },
    WhiteboardKey: { userId: explicit },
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
    CalendarEvent: { creatorId: owned(), createdByDelegateId: explicit },
    EventAttendee: { userId: owned("Participation à un événement de l'organisation : reste avec l'événement") },
    EventReminder: { userId: explicit },
    CalendarAccessGrant: { ownerId: explicit, granteeId: explicit },
    ExternalCalendarOAuthState: { userId: explicit },
    ExternalCalendarConnection: { userId: explicit },
    AgendaFeedToken: { userId: explicit },
    ActivityReport: { userId: explicit },
    SupportStaffKeyShare: { userId: explicit, createdBy: kept(STAFF_AUTHOR) },
    SupportTicket: { creatorId: explicit, assigneeId: explicit },
    SupportTicketKey: { userId: explicit, creatorId: kept(KEY_AUTHOR) },
    SupportMessage: { senderId: owned("Réponse de l'équipe dans le ticket d'une autre personne : reste, attribuée à la fiche anonyme ; part avec le ticket") },
    SupportMessageReaction: { userId: explicit },
    SupportTicketEvent: { actorId: kept("Journal du ticket d'une autre personne ; part avec le ticket (clôture + 1 an)") },
    SupportTag: { createdBy: kept(STAFF_AUTHOR) },
    PinnedMessagesSeen: { userId: explicit },
    // Transcription des appels (L19a) : présence, accord et phrases temporaires partent avec la personne ; la transcription
    // (état d'un appel de l'org) reste, avec l'identifiant de celui qui l'a démarrée ou arrêtée.
    CallTranscript: {
        startedBy: owned("Auteur du démarrage d'une transcription d'appel de l'organisation : état de l'appel, attribué à la fiche anonyme"),
        endedBy: kept("Auteur de l'arrêt d'une transcription d'appel de l'organisation : état de l'appel, attribué à la fiche anonyme"),
        finalizerUserId: explicit,
    },
    CallTranscriptParticipant: { userId: explicit },
    CallTranscriptSegment: { speakerUserId: explicit },
    // Liens de téléchargement (DOWNLOAD_LINKS_FEATURE.md) : ceux qu'elle a créés sont révoqués par l'étape `shareLinks`.
    ShareLink: { createdById: owned("Lien sur un fichier de l'organisation, révoqué à l'effacement : il reste visible des gestionnaires de l'espace jusqu'à sa suppression") },
    ShareLinkRecipient: { userId: explicit },
    ShareLinkEvent: { userId: kept("Journal d'accès d'un lien (sans clé étrangère, sans adresse IP) : part avec la purge du journal du lien") },
};

/**
 * Colonnes candidates, repérées par leur nom dans la DMMF. Le test d'exhaustivité échoue si l'une
 * d'elles n'est pas classée ci-dessus.
 */
export const SUBJECT_COLUMN_NAME =
    /^(userId|.*UserId|.*(user|actor|creator|owner|sender|recipient|members|writers|assignee|grantee|addedBy|pairedBy|revokedBy|grantedBy|createdBy|updatedBy|writtenBy|envelopeResetBy|bannedBy|userOne|userTwo|Delegate)(Id|Ids)?)$/i;
