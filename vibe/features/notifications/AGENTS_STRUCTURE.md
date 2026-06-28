# Notification Feature - Agent Structure

> **Feature**: Notification System for Synco
> **Status**: Implementation Complete (Pending Validation)
> **Excluded**: Capacitor Mobile & Tauri Desktop (per user request)

---

## 🎯 Agent Overview

This document defines the sub-agent structure for the Notification feature. Each agent is responsible for a specific technical area and can be invoked independently.

### Agent Types

| Type | Prefix | Responsibility | Scope |
|------|--------|-----------------|-------|
| Backend | `Agent-Backend-*` | API, Database, Services | synco_api |
| Frontend | `Agent-Frontend-*` | Composables, UI, Firebase | synco_app |
| Documentation | `Agent-Docs-*` | Guides, Status Tracking | Both |

---

## 🏗️ Backend Agents (synco_api)

### 1. Agent-Backend-Database
- **Task ID**: backend-db-001
- **Responsibility**: Prisma schema validation and migration
- **Files**:
  - `prisma/schema.prisma` (Notification, NotificationToken models)
  - Migration files
- **Dependencies**: None
- **Validation**: Schema syntax, model relationships, enum definitions

### 2. Agent-Backend-API
- **Task ID**: backend-api-002
- **Responsibility**: REST API endpoints and validation
- **Files**:
  - `src/routes/notifications.ts`
  - `src/schemas/notifications.ts`
  - `src/middleware/notification.ts`
- **Dependencies**: Agent-Backend-Database
- **Validation**: Route handlers, Zod schemas, permission middleware

### 3. Agent-Backend-FCM
- **Task ID**: backend-fcm-003
- **Responsibility**: Firebase Cloud Messaging integration
- **Files**:
  - `src/config/fcm.ts`
  - `src/services/fcmService.ts`
  - `src/schemas/fcm.ts`
  - `src/types/firebase-admin.d.ts`
- **Dependencies**: None
- **Validation**: Firebase Admin config, token management, message sending

### 4. Agent-Backend-APNS
- **Task ID**: backend-apns-004
- **Responsibility**: Apple Push Notification Service integration
- **Files**:
  - `src/config/apns.ts`
  - `src/services/apnsService.ts`
  - `src/services/apnsCleanup.ts`
  - `src/schemas/apns.ts`
  - `src/types/apn.d.ts`
- **Dependencies**: None
- **Validation**: APNS config, certificate handling, token cleanup

### 5. Agent-Backend-NotificationService
- **Task ID**: backend-ns-005
- **Responsibility**: Unified notification service
- **Files**:
  - `src/services/notificationService.ts`
- **Dependencies**: Agent-Backend-FCM, Agent-Backend-APNS
- **Validation**: Cross-platform notification dispatch, error handling

### 6. Agent-Backend-WebSocket
- **Task ID**: backend-ws-006
- **Responsibility**: Real-time notification delivery via WebSocket
- **Files**:
  - `src/websocket/routes/notifications.ts`
  - `src/websocket/routes/index.ts` (import)
- **Dependencies**: Agent-Backend-Database
- **Validation**: Event handlers, room management, real-time sync

---

## 💻 Frontend Agents (synco_app)

### 1. Agent-Frontend-NotificationComposable
- **Task ID**: frontend-nc-001
- **Responsibility**: Core notification composable
- **Files**:
  - `src/composables/useNotification.ts`
  - `src/types/types.ts` (NotificationType)
- **Dependencies**: None
- **Validation**: State management, methods, WebSocket integration

### 2. Agent-Frontend-FCMComposable
- **Task ID**: frontend-fcm-002
- **Responsibility**: Firebase Web push notifications
- **Files**:
  - `src/composables/useFCM.ts`
  - `src/config/firebase.ts`
  - `public/firebase-messaging-sw.js`
- **Dependencies**: None
- **Validation**: Firebase initialization, token registration, message handling

### 3. Agent-Frontend-UI
- **Task ID**: frontend-ui-003
- **Responsibility**: Notification UI components
- **Files**:
  - `src/components/Notifications/NotificationCenter.vue`
  - `src/components/Notifications/NotificationItem.vue`
  - `src/components/Notifications/index.ts`
- **Dependencies**: Agent-Frontend-NotificationComposable
- **Validation**: Component rendering, props, events, styling

---

## 📚 Documentation Agents

### 1. Agent-Docs-APIGuide
- **Task ID**: docs-api-001
- **Responsibility**: Backend developer guide
- **Files**:
  - `vibe/features/notifications/DEVELOPER_GUIDE_API.md`
  - `vibe/features/notifications/notifications_api.md`
  - `vibe/features/notifications/notifications_database.md`
  - `vibe/features/notifications/notifications_fcm.md`
  - `vibe/features/notifications/notifications_apns.md`
  - `vibe/features/notifications/notifications_websocket.md`
- **Validation**: Completeness, accuracy, code examples

### 2. Agent-Docs-FrontendGuide
- **Task ID**: docs-frontend-002
- **Responsibility**: Frontend developer guide
- **Files**:
  - `vibe/features/notifications/DEVELOPER_GUIDE_FRONTEND.md`
  - `vibe/features/notifications/notifications_composable.md`
  - `vibe/features/notifications/notifications_fcm_web.md`
  - `vibe/features/notifications/notifications_ui.md`
- **Validation**: Completeness, accuracy, usage examples

### 3. Agent-Docs-Status
- **Task ID**: docs-status-003
- **Responsibility**: Implementation status tracking
- **Files**:
  - `vibe/features/notifications/IMPLEMENTATION_STATUS.md` (both repos)
- **Validation**: Accuracy, up-to-date progress

---

## 🚀 Agent Invocation

### Individual Agent
```bash
# Invoke a specific agent
vibe task "Verify Prisma schema and migration" --agent database
```

### Group Invocation
```bash
# Invoke all backend agents
vibe task "Validate entire backend implementation" --agent backend

# Invoke all frontend agents  
vibe task "Validate entire frontend implementation" --agent frontend

# Invoke all documentation agents
vibe task "Validate all documentation" --agent docs
```

### Full Feature Validation (Excluding Capacitor/Tauri)
```bash
# This is what "lance tout automatiquement" means
vibe task "Full notification feature validation" --agent all
```

---

## ✅ Agent Checklist

- [x] Agent-Backend-Database
- [x] Agent-Backend-API
- [x] Agent-Backend-FCM
- [x] Agent-Backend-APNS
- [x] Agent-Backend-NotificationService
- [x] Agent-Backend-WebSocket
- [x] Agent-Frontend-NotificationComposable
- [x] Agent-Frontend-FCMComposable
- [x] Agent-Frontend-UI
- [x] Agent-Docs-APIGuide
- [x] Agent-Docs-FrontendGuide
- [x] Agent-Docs-Status
- [ ] Agent-Frontend-Capacitor (EXCLUDED per user request)
- [ ] Agent-Frontend-Tauri (EXCLUDED per user request)

---

## 📊 Agent Status

| Agent | Status | Last Run | Result |
|-------|--------|----------|--------|
| Agent-Backend-Database | pending | - | - |
| Agent-Backend-API | pending | - | - |
| Agent-Backend-FCM | pending | - | - |
| Agent-Backend-APNS | pending | - | - |
| Agent-Backend-NotificationService | pending | - | - |
| Agent-Backend-WebSocket | pending | - | - |
| Agent-Frontend-NotificationComposable | pending | - | - |
| Agent-Frontend-FCMComposable | pending | - | - |
| Agent-Frontend-UI | pending | - | - |
| Agent-Docs-APIGuide | pending | - | - |
| Agent-Docs-FrontendGuide | pending | - | - |
| Agent-Docs-Status | pending | - | - |

---

## 🎛️ Agent Commands

### For Backend Validation
```bash
# Run all backend agents
vibe task "Validate backend notification implementation" --agent backend
```

### For Frontend Validation
```bash
# Run all frontend agents
vibe task "Validate frontend notification implementation" --agent frontend
```

### For Documentation Validation
```bash
# Run all documentation agents
vibe task "Validate notification documentation" --agent docs
```

### For Complete Feature Validation
```bash
# Run all agents (excludes Capacitor/Tauri)
vibe task "Complete notification feature validation - all agents" --agent all
```

---

*Generated by Mistral Vibe - Notification Feature Coordination*
