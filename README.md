# 🚀 SilverTeams (Synco) - Backend API

**French Sovereign Collaboration Platform** - Secure backend for Slack/Teams alternative

## 📋 Project Overview

SilverTeams (Synco) backend provides the core services for the secure collaboration platform, including authentication, messaging, file storage, and real-time communication.

## 🏗️ Technical Stack

- **Runtime**: Node.js 20+ + Bun
- **Framework**: Express 5
- **Language**: TypeScript (strict mode)
- **Database**: PostgreSQL + Prisma ORM
- **Authentication**: Keycloak SSO
- **Real-time**: Socket.io
- **Calls**: LiveKit (SFU) + PeerJS (P2P)
- **E2EE**: prisma-field-encryption
- **Validation**: Zod

## 🚀 Getting Started

### Prerequisites

- Node.js 20+ / Bun runtime
- PostgreSQL 14+
- Keycloak instance
- Redis (optional for caching)

### Installation

```bash
# Install dependencies
bun install

# Set up database
bun run prisma:migrate

# Start development server
bun run dev
```

### Configuration

Copy `.env.example` to `.env` and configure:

```env
DATABASE_URL=postgresql://user:password@localhost:5432/synco_db
KEYCLOAK_URL=http://localhost:8080
KEYCLOAK_REALM=synco
KEYCLOAK_CLIENT_ID=synco-api
KEYCLOAK_CLIENT_SECRET=your-secret
JWT_SECRET=your-jwt-secret
PORT=3000
```

## 📁 Project Structure

```
src/
├── routes/           # Express routes (messages, users, etc.)
├── websocket/        # Socket.io routes and handlers
├── middleware/       # Authentication and validation
├── lib/              # Core libraries (Prisma, Keycloak)
├── types/            # TypeScript types and interfaces
├── utils/            # Utility functions
└── index.ts          # Main entry point
```

## 🔐 Security Features

- **End-to-End Encryption**: RSA-OAEP + AES-GCM-256
- **Secure Authentication**: Keycloak + JWT
- **Input Validation**: Zod schemas for all endpoints
- **Rate Limiting**: Protection against brute force
- **CORS**: Strict origin policies
- **Helmet**: Security headers
- **Database Encryption**: prisma-field-encryption

## 📖 API Endpoints

### Authentication
- `POST /api/auth/login` - Keycloak login
- `GET /api/users/me` - Get current user
- `GET /api/users/me/organizations` - Get user organizations

### Messaging
- `GET /api/messages/threads/:threadId` - Get thread messages
- `POST /api/messages` - Send message
- `PUT /api/messages/:id` - Edit message
- `DELETE /api/messages/:id` - Delete message

### Real-time (WebSocket)
- `join-dm` - Join direct message room
- `dm:send-message` - Send DM message
- `dm:history` - Get message history
- `dm:new-message` - New message notification

## 🛠️ Available Scripts

```bash
# Development
bun run dev                    # Start dev server

# Database
bun run prisma:migrate        # Run migrations
bun run prisma:generate       # Generate Prisma client
bun run prisma:studio         # Open Prisma studio

# Quality
bun run lint                  # Run ESLint
bun run type-check            # TypeScript validation
bun test                      # Run tests

# Build
bun run build                 # Production build
bun run start                 # Start production server
```

## 🎯 Development Guidelines

- **TypeScript Strict**: Zero `any` types, explicit typing everywhere
- **Security First**: Validate all inputs, sanitize outputs
- **Error Handling**: Try/catch for all async operations
- **Clean Code**: Follow ESLint/Prettier rules
- **Atomic Commits**: Small, focused changes with clear messages
- **No Pushes**: Never push to remote (as per security policy)

## 📖 Documentation

- [SYNCO_CHAT_SESSION_GUIDE.md](../SYNCO_CHAT_SESSION_GUIDE.md) - Development guide
- [E2EE_IMPROVEMENTS.md](../E2EE_IMPROVEMENTS.md) - E2EE roadmap

## 🤝 Contributing

Please refer to the [Development Guide](../SYNCO_CHAT_SESSION_GUIDE.md) for detailed contribution guidelines.

## 📞 Support

For security issues or urgent problems, contact the SilverCore Team immediately.

---

> 💡 **Security is our top priority** - Always follow the strict development rules outlined in the documentation.
