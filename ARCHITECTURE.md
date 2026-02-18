# SilverTeams API - Architecture et Développement

## Flux d'authentification

```
Client
  |
  v
Clerk (Authentification)
  |
  v
Token JWT
  |
  v
API Server (Middleware Clerk)
  |
  +-- Si valide -> Envoyer req.userId
  |
  +-- Si invalide -> Retourner 401
```

## Structure des données

```
Organization (Org home)
  ├── Categories (home)
  ├── Threads (home)
  └── WorkSpaces[]
      ├── Categories
      └── Threads[]
          └── Messages[]
              ├── content (encrypted)
              └── nonce
```

## Points clés de l'architecture

### 1. Pas de flag `isHome`
- Les catégories et threads de l'organisation home utilisent directement `organizationId`
- Les threads des workspaces utilisent `workspaceId`
- Pas de logique de flag pour distinguer

### 2. Tri par `index`
- Les messages n'ont pas de champ `lastMessage`
- Le tri des catégories et threads se fait uniquement par le champ `index`
- La pagination des messages se fait par timestamp (createdAt)

### 3. E2EE Ready
- Les messages stockent le contenu chiffré
- Chaque utilisateur a une clé publique
- Les clés privées restent côté client

### 4. Sécurité
- Toutes les routes `/api/*` requièrent une authentification
- Les utilisateurs ne peuvent modifier que leurs propres messages
- La validation Zod vérifie tous les payloads

## Prochaines étapes

### Phase 2 : WebSockets (Temps réel)
- [ ] Intégrer Socket.io pour les messages en temps réel
- [ ] Implémenter les événements d'utilisateurs en ligne
- [ ] Sync des typing indicators

### Phase 3 : Chiffrement E2EE
- [ ] Générer les paires de clés RSA ou ECDH côté client
- [ ] Implémenter le chiffrement des messages avant envoi
- [ ] Implémenter le déchiffrement côté client
- [ ] Ajouter la gestion des clés publiques

### Phase 4 : Médias et fichiers
- [ ] Implémenter l'upload de fichiers
- [ ] Ajouter les modèles File et Attachment
- [ ] Intégrer un service de stockage (S3, etc.)

### Phase 5 : Permissions avancées
- [ ] Implémenter les rôles (admin, moderator, member)
- [ ] Ajouter les permissions granulaires par channel
- [ ] Gérer les bans et mutes

### Phase 6 : Notifications
- [ ] Implémenter le système de notifications
- [ ] Ajouter les webhooks
- [ ] Notifications push (mobile)

## Commandes utiles

```bash
# Développement
npm run dev                    # Démarrer avec hot reload
npm run build && npm start    # Build et démarrer

# Base de données
npm run prisma:generate       # Générer le client
npm run prisma:migrate        # Créer une migration
npm run prisma:push           # Appliquer les changements
npm run prisma:studio         # Interface GUI

# Qualité du code
npm run lint                  # Linter
npm run type-check            # Vérifier les types TypeScript

# Docker
docker-compose up             # Démarrer avec DB
docker-compose down           # Arrêter
```

## Fichiers importants

- `src/index.ts` - Point d'entrée principal
- `src/middleware/auth.ts` - Authentification Clerk
- `prisma/schema.prisma` - Schéma de la base de données
- `src/validators/index.ts` - Schémas Zod
- `.env.local` - Variables d'environnement

## Debugging

### Logs Prisma
```typescript
const prisma = new PrismaClient({
  log: ['query', 'error', 'warn'],
});
```

### Vérifier les types TypeScript
```bash
npm run type-check
```

### Prisma Studio (interface graphique)
```bash
npm run prisma:studio
# Ouvre http://localhost:5555
```

## Notes importantes

1. **CUID vs UUID** : Le schéma Prisma utilise CUID (plus performant que UUID)
2. **Soft deletes** : Pas implémentés pour le moment, utiliser les suppressions normales
3. **Auditing** : À implémenter pour tracker les modifications
4. **Rate limiting** : À ajouter pour protéger l'API
5. **CORS** : À configurer selon les besoins du frontend
