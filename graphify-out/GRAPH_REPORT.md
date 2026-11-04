# Graph Report - synco_api  (2026-10-14)

## Corpus Check
- 365 files · ~309,995 words
- Verdict: corpus is large enough that graph structure adds value.
- Unclassified: 10 file(s) not represented in the graph (top: (none) 7, .example 1, .lock 1)

## Summary
- 1900 nodes · 4548 edges · 102 communities (94 shown, 8 thin omitted)
- Extraction: 96% EXTRACTED · 4% INFERRED · 0% AMBIGUOUS · INFERRED: 175 edges (avg confidence: 0.83)
- Token cost: 0 input · 0 output

## Community Hubs (Navigation)
- collectors/tasks.ts (+92)
- src/routes/notifications.ts (+53)
- thread.ts (+50)
- routes/activityReports.ts (+47)
- routes/tasks.ts (+37)
- types/webhooks.ts (+37)
- externalCalendarService.ts (+36)
- getPermission.ts (+35)
- Audit pentest 2026-09-14 README (+35)
- controllers/webhooks.ts (+34)
- package.json (+34)
- syncService.ts (+34)
- fail() (+34)
- dependencies (+32)
- compilerOptions (+32)
- cdnTransfers.ts (+31)
- src/routes/support.ts (+29)
- oauthClient.ts (+28)
- validators/index.ts (+28)
- roles.ts (+27)
- src/index.ts (+27)
- cdnTransfers.test.ts (+26)
- webhookAuth.ts (+25)
- orgAiConfig.ts (+25)
- prisma.ts (+24)
- createAndSendNotification() (+23)
- zod (+23)
- recurrence.ts (+23)
- webhookValidation.ts (+22)
- express (+21)
- cdnRoutes.ts (+21)
- users.ts (+21)
- fcmService.ts (+21)
- pentest-2026-09-20.test.ts (+21)
- cdnInternalServer.ts (+20)
- cdnTickets.ts (+19)
- websocket/routes/support.ts (+19)
- orgs.users.ts (+18)
- Pentest audit 2026-09-11 README (+18)
- ref_bun_test (+18)
- aiChat.ts (+18)
- aiTurnRunner.ts (+18)
- notificationService.ts (+18)
- spaces.ts (+17)
- fc4-key-signing.db.test.ts (+17)
- ok() (+17)
- types/types.ts (+17)
- webhookReception.ts (+16)
- services/presence.ts (+16)
- ws.ts (+15)
- Security audit synco_api 20 Sept 2026 (+15)
- ssrfGuard.ts (+15)
- resolvePermission.ts (+14)
- threadAttachmentFolder.ts (+14)
- SilverTeams (Synco) Backend API README (+13)
- Unbounded resource consumption (+13)
- C6 kick member of foreign org (+13)
- getPermission() (+13)
- permissions.config.ts (+13)
- permissionMiddleware.ts (+13)
- admin.ts (+13)
- openai.ts (+13)
- firebase-admin.d.ts (+13)
- pentest-2026-10-01.test.ts (+12)
- .eslintrc.json (+12)
- cdnE2e.test.ts (+12)
- cdnRateLimits.ts (+12)
- linkPreviewFetchService.ts (+12)
- Synco API session log (+12)
- devDependencies (+11)
- aiChatSessionsService.ts (+11)
- googleCalendarIntegration.ts (+10)
- scripts (+10)
- icsRRuleMapper.ts (+9)
- cdnTransferRoutes.ts (+9)
- Google Calendar bidirectional sync spec (+9)
- support-feature.db.test.ts (+8)
- QI10 Metadonnees fichiers diffusees a to (+8)
- linkPreviewImage.ts (+8)
- Secure E2EE webhooks feature spec (+7)
- banService.ts (+7)
- orgBanService.ts (+7)
- listWebhooks() (+6)
- emailService.ts (+6)
- storageQuota.ts (+6)
- uploadTarget.ts (+6)
- webhookLogger.ts (+6)
- websocket/routes/notifications.ts (+6)
- Integrated support (SAV) specification (+6)
- QI4 Chat IA sans controle d'appartenance (+5)
- Webhooks developer documentation (+4)
- thinkTagSplitter.ts (+4)
- M9 Mass assignment on file metadata (+3)
- N1 BOLA/BFLA in tasks module (+3)
- P16 Internal error message leaks (+3)
- generate_certs.sh (+1)
- docker-compose postgres service (+1)
- entrypoint.sh (+1)
- setup.sh (+1)
- QI12 Residus de configuration et deploie
- QI3 Dependances vulnerables pile WebSock
- QW12 Signalisation d'appel sans etat

## God Nodes (most connected - your core abstractions)
1. `prisma` - 102 edges
2. `getPermission()` - 87 edges
3. `express` - 65 edges
4. `ok()` - 55 edges
5. `fail()` - 54 edges
6. `zod` - 34 edges
7. `createAndSendNotification()` - 33 edges
8. `compilerOptions` - 30 edges
9. `@prisma/client` - 26 edges
10. `requireThreadAccess()` - 22 edges

## Surprising Connections (you probably didn't know these)
- `POST /api/livekit/token` --calls--> `getPermission()`  [AMBIGUOUS]
  audits/fix_audit_pentest_full_2026-09-10.md → src/utils/getPermission.ts
- `call:cancel / privateMeet:cancel handlers` --calls--> `createAndSendNotification()`  [EXTRACTED]
  audits/audit_pentest_full_2026-10-01/QW7-push-appel-manque-arbitraire-sans-relation.md → src/services/notificationService.ts
- `POST /cdn/upload` --calls--> `getPermission()`  [EXTRACTED]
  audits/fix_audit_pentest_full_2026-09-11/H8-bola-conteneur-upload-non-valide.md → src/utils/getPermission.ts
- `POST /api/messages` --calls--> `getPermission()`  [EXTRACTED]
  audits/fix_audit_pentest_full_2026-09-11/C1-bola-envoi-message-sans-permission.md → src/utils/getPermission.ts
- `POST /api/orgs/users/:orgId/kick/:kickedId` --calls--> `getPermission()`  [EXTRACTED]
  audits/fix_audit_pentest_full_2026-09-11/C6-bola-kick-membre-org-tierce.md → src/utils/getPermission.ts

## Import Cycles
- 4-file cycle: `src/services/referencesService.ts -> src/websocket/ws.ts -> src/websocket/routes/index.ts -> src/websocket/routes/dm.ts -> src/services/referencesService.ts`
- 4-file cycle: `src/services/referencesService.ts -> src/websocket/ws.ts -> src/websocket/routes/index.ts -> src/websocket/routes/thread.ts -> src/services/referencesService.ts`
- 4-file cycle: `src/websocket/newMessageNotif.ts -> src/websocket/ws.ts -> src/websocket/routes/index.ts -> src/websocket/routes/thread.ts -> src/websocket/newMessageNotif.ts`
- 5-file cycle: `src/services/referencesService.ts -> src/websocket/ws.ts -> src/websocket/routes/index.ts -> src/websocket/routes/privateMeet.ts -> src/websocket/routes/dm.ts -> src/services/referencesService.ts`

## Hyperedges (group relationships)
- **Findings on missing space membership boundary** — audits_audit_pentest_full_2026_10_01_qa2_expulsion_incomplete_acces_residuels, audits_audit_pentest_full_2026_10_01_qa8_frontiere_d_espace_absente_du_module_taches, audits_audit_pentest_full_2026_10_01_qa12_ecriture_dans_un_espace_sans_en_etre_membre, audits_audit_pentest_full_2026_10_01_qa13_gestion_des_salons_sans_acces_au_salon_ni_surcharges_d_espace [INFERRED 0.85]
- **Findings leaking full Prisma rows** — audits_audit_pentest_full_2026_10_01_qa1_fuite_ligne_user_complete_messages_d_un_fichier, audits_audit_pentest_full_2026_10_01_qa4_panel_admin_projection_complete_user_et_organisation, audits_audit_pentest_full_2026_10_01_qa18_mise_a_jour_d_organisation_expose_salons_prives_et_espaces [INFERRED 0.85]
- **AI endpoints missing org/space authorization** — audits_audit_pentest_full_2026_10_01_qi4_chat_ia_sans_controle_appartenance_org, audits_audit_pentest_full_2026_10_01_qi8_fuite_salons_inter_tenant_outil_ia_list_threads, audits_audit_pentest_full_2026_10_01_qi11_proxy_ia_brut_version_durcie_masquee [INFERRED 0.85]
- **Space membership not enforced across channels** — audits_audit_pentest_full_2026_10_01_qi5_pieces_jointes_dm_et_salons_hors_espace_accessibles_a_toute_l_org, audits_audit_pentest_full_2026_10_01_qi7_depot_de_fichier_dans_un_espace_non_membre, audits_audit_pentest_full_2026_10_01_qw2_join_space_sans_appartenance_espace, audits_audit_pentest_full_2026_10_01_qi10_diffusion_metadonnees_fichiers_toute_organisation [INFERRED 0.85]
- **E2EE key overwrite flaws** — audits_audit_pentest_full_2026_10_01_qw5_ecrasement_threadkey_par_membre_distribute, audits_audit_pentest_full_2026_10_01_qw6_substitution_cle_session_ia_autre_membre, audits_audit_pentest_full_2026_10_01_qw3_revocation_membre_sans_eviction_rooms_ni_cles [INFERRED 0.75]
- **Scope-binding failures (permission on A, effect on B)** — audits_fix_audit_pentest_full_2026_09_11_c6_bola_kick_membre_org_tierce, audits_fix_audit_pentest_full_2026_09_11_c7_bola_ecrasement_cles_e2ee_thread, audits_fix_audit_pentest_full_2026_09_11_h8_bola_conteneur_upload_non_valide, audits_fix_audit_pentest_full_2026_09_11_c8_bfla_creation_thread_org_tierce, audits_fix_audit_pentest_full_2026_09_10_cross_tenant_scope_confusion [EXTRACTED 0.95]
- **Webhook token leak to arbitrary-thread injection chain** — audits_fix_audit_pentest_full_2026_09_11_h3_fuite_tokens_cles_webhooks, audits_fix_audit_pentest_full_2026_09_11_c3_bola_webhook_thread_cible_arbitraire, audits_fix_audit_pentest_full_2026_09_11_h4_webhook_cle_publique_egale_privee, audits_fix_audit_pentest_full_2026_09_11_h5_dos_corps_requete_non_borne [EXTRACTED 0.85]
- **OnlyOffice bypass + secret + SSRF chain** — audits_fix_audit_pentest_full_2026_09_11_c4_oracle_signature_jwt_onlyoffice, src_cdn_cdnroutes_onlyoffice_callback, src_cdn_cdnroutes_onlyoffice_config, src_utils_ssrfguard_validateproxyurl, src_middleware_authmiddleware_authmiddleware [EXTRACTED 0.95]
- **Missing resource ownership checks (BOLA family)** — audits_fix_audit_pentest_full_2026_09_11_m3_bola_reactions_sans_verification, audits_fix_audit_pentest_full_2026_09_11_m6_bola_enumeration_categories_org, audits_fix_audit_pentest_full_2026_09_11_m10_bola_deplacement_fichier_dossier, audits_fix_audit_pentest_full_2026_09_14_n1_bola_bfla_module_taches, audits_fix_audit_pentest_full_2026_09_14_n4_detournement_fichiers_edit_message_files [INFERRED 0.85]
- **Rate limiting and resource-consumption weaknesses** — audits_fix_audit_pentest_full_2026_09_11_m2_trust_proxy_rate_limiting_inoperant, audits_fix_audit_pentest_full_2026_09_11_m7_journal_audit_webhook_non_borne, audits_fix_audit_pentest_full_2026_09_11_m8_rate_limit_websocket_par_socket, audits_fix_audit_pentest_full_2026_09_14_n5_ressources_non_bornees_agenda_taches, audits_fix_audit_pentest_full_2026_09_14_n6_pin_bruteforce_protection_inerte [INFERRED 0.75]
- **E2EE material leak routes (REST roles, WebSocket)** — audits_fix_audit_pentest_full_2026_09_20_p1_fuite_e2ee_membres_role_cross_org, audits_fix_audit_pentest_full_2026_09_20_p2_fuite_e2ee_broadcast_websocket_member_new, audits_prior_finding_c5 [EXTRACTED 1.00]
- **Private thread/room access control gaps** — audits_fix_audit_pentest_full_2026_09_20_p4_livekit_salons_vocaux_prives, audits_fix_audit_pentest_full_2026_09_20_p5_search_index_thread_sans_autorisation, audits_fix_audit_pentest_full_2026_09_20_p6_historique_salons_prives_lisible_en_rest, audits_fix_audit_pentest_full_2026_09_20_p19_modification_thread_prive_et_categorie [INFERRED 0.85]
- **Webhook hardening findings** — audits_fix_audit_pentest_full_2026_09_20_p11_test_webhook_sans_permission, audits_fix_audit_pentest_full_2026_09_20_p13_rate_limit_webhook_contournable, audits_fix_audit_pentest_full_2026_09_20_p16_fuite_messages_erreur_internes, audits_fix_audit_pentest_full_2026_09_20_p17_signature_hmac_webhook_optionnelle, audits_fix_audit_pentest_full_2026_09_20_p22_tokens_webhook_en_clair_audit_log [INFERRED 0.85]
- **Notification push pipeline (WS event, notificationService, FCM, APNS)** — vibe_features_notifications_notifications_websocket_notification_send, vibe_features_notifications_developer_guide_api_notification_service, vibe_features_notifications_notifications_fcm_fcmservice, vibe_features_notifications_notifications_apns_apnsservice [EXTRACTED 0.95]
- **External calendar providers sharing ExternalCalendarConnection (Google OAuth, ICS URL, ICS file)** — vibe_features_google_calendar_sync_feature_externalcalendarconnection, vibe_features_google_calendar_sync_feature_oauth_pkce_flow, vibe_features_ics_calendar_import_feature_ssrf_safe_fetch, vibe_features_ics_calendar_import_feature_full_diff_by_uid [EXTRACTED 0.95]
- **Org-membership vs resource boundary remediation (P7, P8, P9 and structural helpers)** — audits_fix_audit_pentest_full_2026_09_20_readme_getpermission_ambiguity, audits_fix_audit_pentest_full_2026_09_20_readme_requirespaceaccess, audits_fix_audit_pentest_full_2026_09_20_p7_fichiers_inter_espaces_issspacemember, audits_fix_audit_pentest_full_2026_09_20_p8_permission_upload_jamais_verifiee_permission_registry_coverage_test [EXTRACTED 0.95]

## Communities (102 total, 8 thin omitted)

### Community 0 - "collectors/tasks.ts (+92)"
Cohesion: 0.05
Nodes (84): baseWhere(), CardOptions, collectTasksAssigned(), collectTasksCompleted(), collectTasksDueSoon(), collectTasksOverdue(), collectTasksStatusChanged(), dateFmt (+76 more)

### Community 1 - "src/routes/notifications.ts (+53)"
Cohesion: 0.06
Nodes (49): QW7 call:cancel push to arbitrary user, QW8 private thread messages broadcast to org/space, QW9 request-thread-keys without check, Audit pentest 2026-10-01 README, Control present on one side, missing on the other, Backend security audit 2026-07-16, Pentest audit 2026-09-10, Full pentest audit 2026-09-10 (+41 more)

### Community 2 - "thread.ts (+50)"
Cohesion: 0.07
Nodes (34): QW1 Plantage processus par payload WebSocket absent, M11 DM and calls without relation, lru-cache, socket.io, KeyAlreadyExistsError, router, canAccessMessageThread(), TransferOriginInput (+26 more)

### Community 3 - "routes/activityReports.ts (+47)"
Cohesion: 0.09
Nodes (39): router, checkSchedule(), CreateReportInput, CreateReportSchema, isValidTimezone(), ScheduleLike, ScheduleShape, SECTION_TYPES (+31 more)

### Community 4 - "routes/tasks.ts (+37)"
Cohesion: 0.10
Nodes (35): QA15 tache rattachee a une liste d une autre organisation, N3 Cross-tenant notification injection, N5 Unbounded fields in agenda/tasks, Notification system (in-app/push/email), emitFolderDeleted(), checkTodoEnabled(), createListSchema, createTagSchema (+27 more)

### Community 5 - "types/webhooks.ts (+37)"
Cohesion: 0.06
Nodes (32): Attachment, CreateWebhookResponse, DiscordWebhookPayload, Embed, EmbedAuthor, EmbedField, EmbedFooter, Express (+24 more)

### Community 6 - "externalCalendarService.ts (+36)"
Cohesion: 0.12
Nodes (31): multer, addIcsUrlSchema, colorSchema, icsFileFieldsSchema, labelSchema, router, upload, runCycle() (+23 more)

### Community 7 - "getPermission.ts (+35)"
Cohesion: 0.10
Nodes (29): QA19 creation d espace avec membres hors organisation, QA9 mentions controle d acces reduit et resolution inter tenant, Cross-tenant BOLA (org membership only checked), canAccessFolder(), canAccessStoredFile(), canAccessSupportFile(), canWriteStoredFile(), fileContainerAllows() (+21 more)

### Community 8 - "Audit pentest 2026-09-14 README (+35)"
Cohesion: 0.08
Nodes (34): Audit pentest 2026-09-14 README, Audit pentest 2026-09-11 (34 fixed flaws), N1 finding (2026-09-14 audit), N2 finding (2026-09-14 audit), N3 finding (2026-09-14 audit), N4 finding (2026-09-14 audit), N5 finding (2026-09-14 audit), N6 finding (2026-09-14 audit) (+26 more)

### Community 9 - "controllers/webhooks.ts (+34)"
Cohesion: 0.12
Nodes (28): L2 Webhook master key warn instead of fail, createWebhook(), deleteWebhook(), getClientIp(), receiveWebhook(), regenerateWebhookToken(), testWebhook(), updateWebhook() (+20 more)

### Community 10 - "package.json (+34)"
Cohesion: 0.06
Nodes (34): author, description, keywords, license, name, overrides, engine.io, qs (+26 more)

### Community 11 - "syncService.ts (+34)"
Cohesion: 0.11
Nodes (28): @googleapis/calendar, @prisma/client, runCycle(), formatUntilUTC(), mapGoogleRecurrenceToSynco(), mapSyncoRecurrenceToGoogle(), RFC-5545, RecurrenceRule (+20 more)

### Community 12 - "fail() (+34)"
Cohesion: 0.14
Nodes (32): attendeesSchema, colorSchema, createEventSchema, recurrenceRuleSchema, reminderSchema, rsvpSchema, updateEventSchema, updateOccurrenceSchema (+24 more)

### Community 13 - "dependencies (+32)"
Cohesion: 0.06
Nodes (33): dependencies, apn, cors, dotenv, express, express-rate-limit, file-type, firebase-admin (+25 more)

### Community 14 - "compilerOptions (+32)"
Cohesion: 0.06
Nodes (32): compilerOptions, alwaysStrict, baseUrl, declaration, declarationMap, esModuleInterop, forceConsistentCasingInFileNames, ignoreDeprecations (+24 more)

### Community 15 - "cdnTransfers.ts (+31)"
Cohesion: 0.14
Nodes (30): abortCdnUpload(), isValidGeometry(), partCount(), CallbackResult, cancelTransfer(), checkReplaceRights(), checkTransferRights(), CompleteBody (+22 more)

### Community 16 - "src/routes/support.ts (+29)"
Cohesion: 0.09
Nodes (27): broadcastEvent(), broadcastTicketUpdated(), claimSchema, createSharesSchema, createStaffKeySchema, createTagSchema, createTicketSchema, EventRow (+19 more)

### Community 17 - "oauthClient.ts (+28)"
Cohesion: 0.13
Nodes (24): QI6 OAuth Google Calendar state non lie au navigateur, google-auth-library, disconnectConnection(), assertGoogleConnection(), getGoogleClientForConnection(), GoogleClient, GoogleConnection, assertConfigured() (+16 more)

### Community 18 - "validators/index.ts (+28)"
Cohesion: 0.07
Nodes (28): baseE2EEFields, changePasswordSchema, createCategorySchema, createFolderSchema, createMessageSchema, createOrgSchema, createThreadSchema, createWorkSpaceSchema (+20 more)

### Community 19 - "roles.ts (+27)"
Cohesion: 0.11
Nodes (26): QA10 retrait de role sans recoupement d organisation, QA3 escalade org roles via surcharges de permissions, QA6 absence de hierarchie destitution des administrateurs, QA7 admin supprime le compte d un autre admin, P10 Cross-org permission overrides, P3 ORG_ROLES to ADMIN escalation, H2 (earlier audit finding), Permission escalation / missing role hierarchy (+18 more)

### Community 20 - "src/index.ts (+27)"
Cohesion: 0.08
Nodes (23): P15 Missing quotas on costly flows, aiLimiter, apiLimiter, app, cdnAuthFailureLimiter, cdnUserLimiters, __dirname, linkPreviewLimiter (+15 more)

### Community 21 - "cdnTransfers.test.ts (+26)"
Cohesion: 0.10
Nodes (18): expireTransfers(), ORPHAN_MIN_AGE_MS, runOnce(), startCdnMaintenance(), sweepOrphanBlobs(), OPEN_TRANSFER_GRACE_MS, call(), callback() (+10 more)

### Community 22 - "webhookAuth.ts (+25)"
Cohesion: 0.14
Nodes (15): P11 testWebhook without ORG_WEBHOOKS permission, P17 Optional webhook HMAC signature, getClientIp(), logWebhookRequest(), redactWebhookPath(), webhookAuth(), main(), safeEquals() (+7 more)

### Community 23 - "orgAiConfig.ts (+25)"
Cohesion: 0.15
Nodes (23): loadOrgAiConfig(), AI_PROVIDER_IDS, AiConfigUpdate, AiProviderEntry, AiProviderId, applyAiConfigUpdate(), cleanEntry(), extractIncomingKeys() (+15 more)

### Community 24 - "prisma.ts (+24)"
Cohesion: 0.13
Nodes (13): QA11 adhesion forcee a une organisation, P4 LiveKit private voice rooms open to all members, P5 Search index without access control, P6 Private thread history readable via REST, livekit-server-sdk, adapter, globalClient, pool (+5 more)

### Community 25 - "createAndSendNotification() (+23)"
Cohesion: 0.16
Nodes (20): QA5 acces agenda lecture promu en ecriture, checkAgendaEnabled(), colorPatchSchema, colorSchema, inviteSchema, levelSchema, requestSchema, respondSchema (+12 more)

### Community 26 - "zod (+23)"
Cohesion: 0.15
Nodes (15): apn, zod, getAPNProvider(), getAPNSTopic(), isAPNSConfigured(), requiredEnvVars, APNSNotificationSchema, APNSResultSchema (+7 more)

### Community 27 - "recurrence.ts (+23)"
Cohesion: 0.13
Nodes (21): ical-generator, node-cron, fireOneOffReminders(), fireRecurringReminders(), tick(), buildAgendaIcsFeed(), FREQ_MAP, toIcalRepeating() (+13 more)

### Community 28 - "webhookValidation.ts (+22)"
Cohesion: 0.11
Nodes (19): getWebhook(), getWebhookStats(), attachmentSchema, createWebhookSchema, embedAuthorSchema, embedFieldSchema, embedFooterSchema, embedSchema (+11 more)

### Community 29 - "express (+21)"
Cohesion: 0.17
Nodes (14): QA12 ecriture dans un espace sans en etre membre, QA13 gestion des salons sans acces au salon ni surcharges d espace, QA20 controles fondes sur le role legacy orgmember, QA2 expulsion incomplete acces residuels, QA8 frontiere d espace absente du module taches, P19 FOLDER_MANAGE can unprivatize/move thread, P23 Non-strict Zod validation, P24 Unvalidated reaction emoji (+6 more)

### Community 30 - "cdnRoutes.ts (+21)"
Cohesion: 0.15
Nodes (10): L5 Upload fallback to client MIME type, router, updateFileMetaSchema, emitFileDeleted(), emitFileEvent(), emitFolderEvent(), fileManager, FileNotFoundError (+2 more)

### Community 31 - "users.ts (+21)"
Cohesion: 0.14
Nodes (19): N6 PIN brute-force protection inert, P12 Arbitrary Keycloak attributes write, P25 Email changeable without verification, PIN unlock scheme v3 (server-assisted), @keycloak/keycloak-admin-client, getAdminClient(), kcAdminClient, updateUserSettings() (+11 more)

### Community 32 - "fcmService.ts (+21)"
Cohesion: 0.15
Nodes (17): firebase-admin, getFirebaseApp(), getFirebaseConfig(), getFirebaseMessaging(), isFCMConfigured(), requiredEnvVars, FCMNotificationSchema, FCMResultSchema (+9 more)

### Community 33 - "pentest-2026-09-20.test.ts (+21)"
Cohesion: 0.11
Nodes (19): authed(), del(), emitted, FOLDER_MGR, GUEST, INSIDER, MEMBER, ORG_A (+11 more)

### Community 34 - "cdnInternalServer.ts (+20)"
Cohesion: 0.19
Nodes (17): call(), revokeUserTickets(), cdnConfig, completeSchema, createCdnCallbackApp(), parseJson(), startCdnCallbackServer(), verifySignature() (+9 more)

### Community 35 - "cdnTickets.ts (+19)"
Cohesion: 0.15
Nodes (16): DOMAIN, DOWNLOAD_TICKET_TTL_SECS, DownloadClaims, MAX_PART_SIZE, MAX_PARTS, MIN_PART_SIZE, nowSecs(), signClaims() (+8 more)

### Community 36 - "websocket/routes/support.ts (+19)"
Cohesion: 0.16
Nodes (15): Express, Request, supportMiddleware(), requireStaff(), supportMessageInclude, SupportMessageWithRelations, toSupportMessageDTO(), userSelectMinimal (+7 more)

### Community 37 - "orgs.users.ts (+18)"
Cohesion: 0.17
Nodes (14): QA17 liens d invitation d organisation sans duree maximale, call(), emitted, leftRooms, send(), USERS, revokeOrgMembership(), revokeSpaceMembership() (+6 more)

### Community 38 - "Pentest audit 2026-09-11 README (+18)"
Cohesion: 0.16
Nodes (19): BFLA (Broken Function Level Authorization), BOLA (Broken Object Level Authorization), L3 Full ZodError leaked to client, L6 ts-ignore masking unresolved types, L7 100-year invite links, M10 BOLA on file/folder move destination, M1 SSRF DNS rebinding and missing ranges, M2 trust proxy missing, rate limiting ineffective (+11 more)

### Community 39 - "ref_bun_test (+18)"
Cohesion: 0.15
Nodes (9): loadCdnConfig(), parseListen(), parseUrl(), readSecret(), reloadCdnConfig(), required(), base, ed25519Pem (+1 more)

### Community 40 - "aiChat.ts (+18)"
Cohesion: 0.15
Nodes (13): choiceSchema, executeToolSchema, getAdapterForProvider(), OrgAiConfigResult, router, startTurnSchema, toolResultSchema, TurnContext (+5 more)

### Community 41 - "aiTurnRunner.ts (+18)"
Cohesion: 0.19
Nodes (16): newId(), ResumeDecision, resumeTurn(), runLoop(), safeJsonParse(), startTurn(), toolManifest, TurnPersistence (+8 more)

### Community 42 - "notificationService.ts (+18)"
Cohesion: 0.14
Nodes (15): NotificationEmailDetail, NotificationEmailKind, emailContent(), EMAILED_TYPES, EmailMode, filterUnmutedRecipients(), formatDateRange(), formatDueDate() (+7 more)

### Community 43 - "spaces.ts (+17)"
Cohesion: 0.15
Nodes (12): QA16 adresse e mail exposee via le pseudo, QA18 mise a jour d organisation expose salons prives et espaces, QA1 fuite ligne user complete messages d un fichier, QA4 panel admin projection complete user et organisation, Unprojected User/Organization row exposes encrypted fields, prisma/schema.prisma, checkFilesEnabled(), call() (+4 more)

### Community 44 - "fc4-key-signing.db.test.ts (+17)"
Cohesion: 0.13
Nodes (9): QW5 Ecrasement ThreadKey par distribute-thread-keys, QW6 Substitution cle session IA, E2EE key overwrite via upsert, router, router, json(), RUN_ID, CAT (+1 more)

### Community 45 - "ok() (+17)"
Cohesion: 0.24
Nodes (14): P26 get_task AI tool wrong signature, listActivityReportsForAgent(), ok(), ServiceResult, ToolCategory, ToolExecutionContext, ToolSpec, listMembers() (+6 more)

### Community 46 - "types/types.ts (+17)"
Cohesion: 0.18
Nodes (12): Category, DMMessage, DMMessageReaction, Folder, Message, MessageReaction, Org, OrgMember (+4 more)

### Community 47 - "webhookReception.ts (+16)"
Cohesion: 0.18
Nodes (14): H5 unbounded request body on public route, createCustomWebhookLimiter(), DEFAULT_IP_RATE_LIMIT_PER_MINUTE, DEFAULT_RATE_LIMIT_PER_MINUTE, getClientIp(), globalWebhookLimiter, isWebhookRateLimited(), resetWebhookRateLimit() (+6 more)

### Community 48 - "services/presence.ts (+16)"
Cohesion: 0.26
Nodes (15): broadcastStatus(), computeLiveStatus(), offlineGraceTimers, orgRoomsOf(), recomputeLiveStatus(), registerConnection(), setBackground(), setForeground() (+7 more)

### Community 49 - "ws.ts (+15)"
Cohesion: 0.16
Nodes (14): L4 WebSocket rooms based on OrgKey, M4 JWT audience not verified, OrgMember vs OrgKey models, client, __dirname, getKey(), LIGHT_EVENTS, port (+6 more)

### Community 50 - "Security audit synco_api 20 Sept 2026 (+15)"
Cohesion: 0.17
Nodes (15): P18 Folder parent from another space, P7 Cross-space file and folder access, isSpaceMember helper, WorkSpace.membersId boundary, P8 UPLOAD permission never evaluated, GUEST role (read-only external), PERMISSION_REGISTRY coverage test, Security audit synco_api 20 Sept 2026 (+7 more)

### Community 51 - "ssrfGuard.ts (+15)"
Cohesion: 0.17
Nodes (11): RFC-1918, detectImageContentType(), fetchLinkPreviewImage(), LinkPreviewImageResult, ALLOWED_AI_HOSTS, BLOCKED, BLOCKED_IPV4, BLOCKED_IPV6 (+3 more)

### Community 52 - "resolvePermission.ts (+14)"
Cohesion: 0.23
Nodes (14): C2 categories modify/delete unauthenticated, H1 type confusion neutralizing 28 permission checks, Boolean compared to string ALLOW (fail-closed tautology), H2 role position hierarchy full access, PATCH/DELETE /api/categories/:catId, POST /:orgId/roles, buildOverrideMap(), FullResolvedPermissions (+6 more)

### Community 53 - "threadAttachmentFolder.ts (+14)"
Cohesion: 0.22
Nodes (10): adoptLegacyFolders(), attachmentDayFolderName(), ensureThreadAttachmentsFolder(), FolderScope, getOrCreateDayFolder(), getOrCreateThreadFolder(), locks, PARIS_DAY (+2 more)

### Community 54 - "SilverTeams (Synco) Backend API README (+13)"
Cohesion: 0.14
Nodes (14): QA14 regression p20 imports perdus module taches, GitHub Container Registry (ghcr.io), Docker publish workflow (push to main -> GHCR prod image), Build Check workflow (PR to main), bun install, prisma:generate, build, SilverTeams (Synco) Backend API README, Bun runtime, E2EE RSA-OAEP + AES-GCM-256 / prisma-field-encryption (+6 more)

### Community 55 - "Unbounded resource consumption (+13)"
Cohesion: 0.18
Nodes (14): QI13 Quota webhook epuisable sans token, QI14 Garde SSRF plages IPv6/reservees manquantes, QI15 Token webhook journalise en clair, QI1 XSS stocke via embeds webhook GitHub, QI2 Quota de stockage illimite par defaut, QI9 Synchronisation ICS bloquable et non bornee, QW10 send-message WRITE ignore et replyToId hors salon, QW11 Statut de presence non valide (+6 more)

### Community 56 - "C6 kick member of foreign org (+13)"
Cohesion: 0.20
Nodes (14): Cross-tenant scope confusion (client orgId trusted), C1 message send without permission, C3 webhook target thread controlled by caller, C6 kick member of foreign org, Permission checked on one object, effect applied on another, C7 overwrite thread E2EE keys, Zod validates shape, not ownership, C8 thread creation in foreign org (+6 more)

### Community 57 - "getPermission() (+13)"
Cohesion: 0.23
Nodes (13): H7 file overwrite by plain member, PUT /cdn/content/:id, POST /cdn/disable-e2ee/:id, disableFeedToken(), FeedTokenSummary, feedUrl(), generateToken(), getFeedTokenStatus() (+5 more)

### Community 58 - "permissions.config.ts (+13)"
Cohesion: 0.15
Nodes (11): DefaultRolePermissions, PERMISSION_KEYS, PERMISSION_REGISTRY, PermissionMeta, permissionSchema, PermissionValue, permissionValueSchema, SYSTEM_ROLES (+3 more)

### Community 59 - "permissionMiddleware.ts (+13)"
Cohesion: 0.19
Nodes (9): Permission, Express, findOrgIdByFileId(), findOrgIdByFolderId(), findOrgIdBySpaceId(), Request, requirePermission(), PermissionTarget (+1 more)

### Community 60 - "admin.ts (+13)"
Cohesion: 0.15
Nodes (10): checkBanTarget(), cleanupStaffKeySharesIfNotStaff(), isAdminUser(), router, staffKeySharesSchema, userSelect, BRAND_DARK, disconnectBannedUser() (+2 more)

### Community 61 - "openai.ts (+13)"
Cohesion: 0.30
Nodes (7): CreateCompletionParams, NormalizedEvent, ToolManifestEntry, StoredMessage, StoredToolCall, ToolCallStatus, UsageInfo

### Community 62 - "firebase-admin.d.ts (+13)"
Cohesion: 0.14
Nodes (8): App, AppOptions, firebase-admin, firebase-admin/app, firebase-admin/messaging, Messaging, TokenMessage, TopicMessage

### Community 63 - "pentest-2026-10-01.test.ts (+12)"
Cohesion: 0.22
Nodes (8): P21 Unauthenticated PeerJS server, peer, peerServer, port, g, mac(), signPeerTicket(), verifyPeerTicket()

### Community 64 - ".eslintrc.json (+12)"
Cohesion: 0.15
Nodes (12): env, es2020, node, extends, parser, parserOptions, ecmaVersion, sourceType (+4 more)

### Community 65 - "cdnE2e.test.ts (+12)"
Cohesion: 0.19
Nodes (7): apiCall(), bearer(), downloadTicket(), openUpload(), { privateKey, publicKey }, SECRET_HEX, upload()

### Community 66 - "cdnRateLimits.ts (+12)"
Cohesion: 0.22
Nodes (10): CdnRateLimitOptions, common, createCdnAuthFailureLimiter(), createCdnUserLimiters(), DEFAULT_CDN_RATE_LIMITS, isRead(), isTransferFollowUp(), LIMITS (+2 more)

### Community 67 - "linkPreviewFetchService.ts (+12)"
Cohesion: 0.32
Nodes (10): fetchLinkPreview(), LinkPreviewFetchResult, cache, getLinkPreview(), LinkPreviewResult, decodeEntities(), extractOpenGraphTags(), LinkPreviewData (+2 more)

### Community 68 - "Synco API session log (+12)"
Cohesion: 0.18
Nodes (12): Synco development session guide, Synco stack (Express 5, Prisma, Socket.io, Keycloak, LiveKit, Vue 3), Synco P2P E2EE protocol (ECDH P-256, HKDF, AES-GCM), Synco AI Agent Rules, Rule: commit but never git push, Rule: append session entry to session_log, Synco API session log, Session 10 Sept 2026: AI session E2EE (AiSessionKey) (+4 more)

### Community 69 - "devDependencies (+11)"
Cohesion: 0.17
Nodes (12): devDependencies, prisma, @swc/cli, @swc/core, ts-node, @types/bun, @types/cors, @types/express (+4 more)

### Community 70 - "aiChatSessionsService.ts (+11)"
Cohesion: 0.27
Nodes (9): PendingToolCall, SessionStatus, getOwnedSession(), LoadedSession, loadOrCreateSession(), makePersistence(), parseMessages(), RUN_ID (+1 more)

### Community 71 - "googleCalendarIntegration.ts (+10)"
Cohesion: 0.18
Nodes (8): RFC-6265, express-rate-limit, feedLimiter, router, GCAL_COOKIE_OPTS, router, webhookLimiter, resolveAndTouchFeedToken()

### Community 72 - "scripts (+10)"
Cohesion: 0.18
Nodes (11): scripts, build, dev, lint, prisma:generate, prisma:migrate, prisma:push, prisma:studio (+3 more)

### Community 73 - "icsRRuleMapper.ts (+9)"
Cohesion: 0.24
Nodes (8): node-ical, IGNORABLE_KEYS, SUPPORTED_FREQ, dateOnlyToUtcMidnight(), fromIcsEvent(), MappedIcsEvent, RFC-5545, unwrap()

### Community 74 - "cdnTransferRoutes.ts (+9)"
Cohesion: 0.22
Nodes (9): contentSchema, createSchema, json, optionalChannel, optionalId, replaceSchema, router, sendError() (+1 more)

### Community 75 - "Google Calendar bidirectional sync spec (+9)"
Cohesion: 0.27
Nodes (8): Google Calendar bidirectional sync spec, ExternalCalendarConnection model, Google OAuth PKCE flow with fixed redirect_uri, Google sync pull (syncToken) and push (fire-and-forget), ICS calendar import spec, ICS import full diff by UID, icsRRuleMapper (FREQ/INTERVAL/UNTIL/COUNT only), SSRF-safe ICS fetch (pinned IP, manual redirects)

### Community 76 - "support-feature.db.test.ts (+8)"
Cohesion: 0.31
Nodes (6): QA21 super admin duplique et valeur de repli codee en dur, IS_SUPER_ADMIN_CONFIGURED, SUPER_ADMIN_ID, createTicket(), send(), USERS

### Community 77 - "QI10 Metadonnees fichiers diffusees a to (+8)"
Cohesion: 0.39
Nodes (9): QI10 Metadonnees fichiers diffusees a toute l'org, QI5 Pieces jointes DM/salons accessibles a toute l'org, QI7 Depot de fichier dans espace non membre, QW2 join-space sans appartenance a l'espace, QW3 Revocation membre sans eviction rooms ni cles, CDN file access control (fileAccess.ts), Member revocation incomplete (socket rooms, keys), Space membership (WorkSpace.membersId, fix P7) (+1 more)

### Community 78 - "linkPreviewImage.ts (+8)"
Cohesion: 0.33
Nodes (6): router, querySchema, router, mac(), signImagePreviewTicket(), verifyImagePreviewTicket()

### Community 79 - "Secure E2EE webhooks feature spec (+7)"
Cohesion: 0.39
Nodes (8): P13 webhook rate limit bypass, Webhooks implementation status, Webhook reception middleware chain, Prisma models Webhook, WebhookMessage, WebhookAuditLog, Secure E2EE webhooks feature spec, Webhook three-level auth (URL token, HMAC, E2EE), Webhook rate limiting (100/min webhook, 1000/min IP), webhookCrypto master-key private key encryption

### Community 80 - "banService.ts (+7)"
Cohesion: 0.32
Nodes (6): banMiddleware(), banCache, BanState, getBanState(), invalidateBanState(), NOT_BANNED

### Community 81 - "orgBanService.ts (+7)"
Cohesion: 0.32
Nodes (6): orgBanMiddleware(), getOrgBanState(), invalidateOrgBanState(), NOT_BANNED, orgBanCache, OrgBanState

### Community 82 - "listWebhooks() (+6)"
Cohesion: 0.29
Nodes (7): Offline PIN brute-force on leaked encryptedPrivateKey, H3 webhook tokens/keys exposed, H4 webhook public key equals private key, listOrgWebhooks(), listWebhooks(), toListedWebhook(), generateKeyPair (symmetric key)

### Community 83 - "emailService.ts (+6)"
Cohesion: 0.29
Nodes (4): dotenv, nodemailer, SendEmailOptions, transporter

### Community 84 - "storageQuota.ts (+6)"
Cohesion: 0.33
Nodes (5): isSerializationFailure(), MAX_OPEN_BYTES_PER_USER, MAX_OPEN_TRANSFERS_PER_USER, OpenTransferResult, openTransferWithQuota()

### Community 85 - "uploadTarget.ts (+6)"
Cohesion: 0.33
Nodes (5): ensureTaskAttachmentsFolder(), resolveSupportUploadTarget(), SUPPORT_MAX_FILE_BYTES, SUPPORT_MAX_TICKET_BYTES, UploadTargetResult

### Community 86 - "webhookLogger.ts (+6)"
Cohesion: 0.52
Nodes (6): getActionFromRequest(), getClientIp(), getErrorMessage(), logWebhookRequest(), webhookErrorLogger(), webhookLogger()

### Community 87 - "websocket/routes/notifications.ts (+6)"
Cohesion: 0.29
Nodes (5): Ack, GetUnreadCountSchema, MarkAllReadSchema, MarkReadSchema, SendNotificationSchema

### Community 88 - "Integrated support (SAV) specification (+6)"
Cohesion: 0.43
Nodes (6): Integrated support (SAV) specification, Ticket claim with conditional write (409 if taken), SupportStaffKey versioned team key, Support team (super-admin, admin, moderator), SupportTicketKey PUBLIC and INTERNAL channel keys, Support ticket PUBLIC and INTERNAL channels

### Community 89 - "QI4 Chat IA sans controle d'appartenance (+5)"
Cohesion: 0.53
Nodes (6): QI11 Proxy IA brut masque la version durcie, QI4 Chat IA sans controle d'appartenance org, QI8 Fuite salons inter-tenant via list_threads, AI routes org membership check, AI toolRegistry server tools, ai.ts

### Community 90 - "Webhooks developer documentation (+4)"
Cohesion: 0.50
Nodes (5): P17 webhook HMAC signature optional (requireSignature fix), Webhooks developer documentation, Webhook HMAC-SHA256 signature with anti-replay timestamp, Webhook payload formats (Synco, Discord, GitHub, generic), Webhooks user guide

### Community 92 - "M9 Mass assignment on file metadata (+3)"
Cohesion: 0.50
Nodes (4): src/cdn/FileManager.ts updateMetadata, M9 Mass assignment on file metadata, N4 File hijack via edit-message-files, src/websocket/routes/thread.ts edit-message-files

### Community 93 - "N1 BOLA/BFLA in tasks module (+3)"
Cohesion: 0.67
Nodes (4): N1 BOLA/BFLA in tasks module, N2 BFLA agenda event in third-party org, getPermission / resolvePermissions permission engine, checkTodoEnabled / checkAgendaEnabled module middleware

### Community 94 - "P16 Internal error message leaks (+3)"
Cohesion: 0.50
Nodes (4): P16 Internal error message leaks, P22 Webhook tokens in clear in audit log, H3 (earlier audit finding), L3 (earlier audit finding)

## Ambiguous Edges - Review These
- `getPermission()` → `POST /api/livekit/token`  [AMBIGUOUS]
  audits/fix_audit_pentest_full_2026-09-10.md · relation: calls

## Knowledge Gaps
- **593 isolated node(s):** `parser`, `eslint:recommended`, `ecmaVersion`, `sourceType`, `node` (+588 more)
  These have ≤1 connection - possible missing edges or undocumented components. (Counts symbols only; 706 node(s) total have ≤1 connection when file, concept and rationale nodes are included.)
- **8 thin communities (<3 nodes) omitted from report** — run `graphify query` to explore isolated nodes.

## Suggested Questions
_Questions this graph is uniquely positioned to answer:_

- **What is the exact relationship between `getPermission()` and `POST /api/livekit/token`?**
  _Edge tagged AMBIGUOUS (relation: calls) - confidence is low._
- **Why does `prisma` connect `prisma.ts (+24)` to `collectors/tasks.ts (+92)`, `src/routes/notifications.ts (+53)`, `thread.ts (+50)`, `routes/activityReports.ts (+47)`, `routes/tasks.ts (+37)`, `externalCalendarService.ts (+36)`, `getPermission.ts (+35)`, `controllers/webhooks.ts (+34)`, `syncService.ts (+34)`, `fail() (+34)`, `cdnTransfers.ts (+31)`, `src/routes/support.ts (+29)`, `oauthClient.ts (+28)`, `roles.ts (+27)`, `src/index.ts (+27)`, `cdnTransfers.test.ts (+26)`, `webhookAuth.ts (+25)`, `createAndSendNotification() (+23)`, `zod (+23)`, `recurrence.ts (+23)`, `express (+21)`, `cdnRoutes.ts (+21)`, `users.ts (+21)`, `fcmService.ts (+21)`, `pentest-2026-09-20.test.ts (+21)`, `websocket/routes/support.ts (+19)`, `orgs.users.ts (+18)`, `aiChat.ts (+18)`, `notificationService.ts (+18)`, `spaces.ts (+17)`, `fc4-key-signing.db.test.ts (+17)`, `ok() (+17)`, `webhookReception.ts (+16)`, `services/presence.ts (+16)`, `ws.ts (+15)`, `resolvePermission.ts (+14)`, `threadAttachmentFolder.ts (+14)`, `getPermission() (+13)`, `admin.ts (+13)`, `pentest-2026-10-01.test.ts (+12)`, `aiChatSessionsService.ts (+11)`, `googleCalendarIntegration.ts (+10)`, `support-feature.db.test.ts (+8)`, `banService.ts (+7)`, `orgBanService.ts (+7)`, `storageQuota.ts (+6)`, `uploadTarget.ts (+6)`, `webhookLogger.ts (+6)`, `websocket/routes/notifications.ts (+6)`?**
  _High betweenness centrality (0.128) - this node is a cross-community bridge._
- **What connects `parser`, `eslint:recommended`, `ecmaVersion` to the rest of the system?**
  _593 weakly-connected nodes found - possible documentation gaps or missing edges._
- **Should `collectors/tasks.ts (+92)` be split into smaller, more focused modules?**
  _Cohesion score 0.05119214586255259 - nodes in this community are weakly interconnected._
- **Why does `express` connect `express (+21)` to `src/routes/notifications.ts (+53)`, `thread.ts (+50)`, `routes/activityReports.ts (+47)`, `routes/tasks.ts (+37)`, `externalCalendarService.ts (+36)`, `getPermission.ts (+35)`, `controllers/webhooks.ts (+34)`, `package.json (+34)`, `fail() (+34)`, `src/routes/support.ts (+29)`, `roles.ts (+27)`, `src/index.ts (+27)`, `cdnTransfers.test.ts (+26)`, `webhookAuth.ts (+25)`, `prisma.ts (+24)`, `createAndSendNotification() (+23)`, `webhookValidation.ts (+22)`, `cdnRoutes.ts (+21)`, `users.ts (+21)`, `pentest-2026-09-20.test.ts (+21)`, `cdnInternalServer.ts (+20)`, `websocket/routes/support.ts (+19)`, `orgs.users.ts (+18)`, `ref_bun_test (+18)`, `aiChat.ts (+18)`, `spaces.ts (+17)`, `fc4-key-signing.db.test.ts (+17)`, `webhookReception.ts (+16)`, `permissionMiddleware.ts (+13)`, `admin.ts (+13)`, `cdnE2e.test.ts (+12)`, `cdnRateLimits.ts (+12)`, `googleCalendarIntegration.ts (+10)`, `cdnTransferRoutes.ts (+9)`, `support-feature.db.test.ts (+8)`, `linkPreviewImage.ts (+8)`, `banService.ts (+7)`, `orgBanService.ts (+7)`, `webhookLogger.ts (+6)`?**
  _High betweenness centrality (0.116) - this node is a cross-community bridge._
- **Should `src/routes/notifications.ts (+53)` be split into smaller, more focused modules?**
  _Cohesion score 0.05520614954577219 - nodes in this community are weakly interconnected._
- **Why does `zod` connect `zod (+23)` to `src/routes/notifications.ts (+53)`, `thread.ts (+50)`, `routes/activityReports.ts (+47)`, `routes/tasks.ts (+37)`, `externalCalendarService.ts (+36)`, `getPermission.ts (+35)`, `controllers/webhooks.ts (+34)`, `package.json (+34)`, `fail() (+34)`, `src/routes/support.ts (+29)`, `validators/index.ts (+28)`, `roles.ts (+27)`, `prisma.ts (+24)`, `createAndSendNotification() (+23)`, `webhookValidation.ts (+22)`, `express (+21)`, `cdnRoutes.ts (+21)`, `users.ts (+21)`, `fcmService.ts (+21)`, `cdnInternalServer.ts (+20)`, `aiChat.ts (+18)`, `aiTurnRunner.ts (+18)`, `spaces.ts (+17)`, `ok() (+17)`, `permissions.config.ts (+13)`, `admin.ts (+13)`, `cdnTransferRoutes.ts (+9)`, `linkPreviewImage.ts (+8)`, `websocket/routes/notifications.ts (+6)`?**
  _High betweenness centrality (0.084) - this node is a cross-community bridge._