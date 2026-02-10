# Contribution Guide - SilverTeams API

## 🤝 Comment Contribuer

Merci de votre intérêt pour contribuer à SilverTeams! Ce guide explique comment procéder.

## ✅ Avant de Commencer

1. Vérifiez que votre contribution n'est pas déjà en cours (check les Issues ouvertes)
2. Lisez le code existant pour comprendre les patterns
3. Respectez la structure et l'architecture du projet

## 🔄 Workflow de Contribution

### 1. Fork et Clone

```bash
# Fork le repository sur GitHub
# Puis clone votre fork
git clone https://github.com/YOUR_USERNAME/silverteams_api.git
cd silverteams_api

# Ajouter upstream
git remote add upstream https://github.com/silverteams/api.git
```

### 2. Créer une Branche

```bash
# Créer une branche pour votre feature/fix
git checkout -b feature/description-feature
# ou
git checkout -b fix/description-bug
```

**Convention de nommage**:
- `feature/` - Nouvelle fonctionnalité
- `fix/` - Correction de bug
- `docs/` - Documentation
- `refactor/` - Refactorisation
- `perf/` - Optimisation performance
- `security/` - Correction de sécurité

### 3. Développer

```bash
# Installer les dépendances
npm install

# Lancer en dev
npm run dev

# Tester votre code
npm run type-check
npm run lint
```

### 4. Commit

```bash
# Format des commits
git commit -m "type: description brève

Description détaillée si nécessaire.
Explique le pourquoi et le comment.

Fixes #123  # Référencer les issues
"
```

**Types de commits**:
- `feat:` - Nouvelle fonctionnalité
- `fix:` - Correction bug
- `docs:` - Documentation
- `refactor:` - Refactorisation
- `perf:` - Optimisation
- `test:` - Tests
- `chore:` - Maintenance

### 5. Push et Pull Request

```bash
# Push vers votre fork
git push origin feature/description-feature

# Créer une Pull Request sur GitHub
# - Titre descriptif
# - Description détaillée
# - Référencer les issues (#123)
# - Mentions des reviewers si nécessaire
```

## 📋 Checklist PR

Avant de soumettre une PR, assurez-vous que:

- [ ] Le code est formaté (`npm run format`)
- [ ] Aucune erreur lint (`npm run lint`)
- [ ] Types TypeScript OK (`npm run type-check`)
- [ ] Documentation mise à jour
- [ ] Commits bien structurés
- [ ] Branch à jour avec `main`
- [ ] Aucun conflit de merge
- [ ] Tests passent (si applicables)

## 🎨 Conventions de Code

### TypeScript

```typescript
// ✅ BON
async function createMessage(
  senderId: string,
  channelId: string,
  payload: MessagePayload
): Promise<Message> {
  // Logique
}

// ❌ MAUVAIS
async function create(a: any, b: any, p: any): Promise<any> {
  // Logique
}
```

### Nommage

```typescript
// ✅ BON
const messageService = new MessageService();
const isVerified = true;
const MAX_RETRIES = 3;

// ❌ MAUVAIS
const ms = new MessageService();
const verified = true;
const max_retries = 3;
```

### Imports

```typescript
// ✅ BON - Ordre: externe, projet, locale
import express from 'express';
import { MessageService } from '@/services';
import { validateBody } from '@/middlewares';

// ❌ MAUVAIS - Désordonné
import { validateBody } from '@/middlewares';
import express from 'express';
import { MessageService } from '@/services';
```

### Commentaires

```typescript
// ✅ BON - Explique le pourquoi
// Vérifier que l'utilisateur a accès au canal
// avant de créer le message (sécurité)
if (!userHasChannelAccess(userId, channelId)) {
  throw new AppError('UNAUTHORIZED', 'Accès refusé', 403);
}

// ❌ MAUVAIS - État l'évident
// Vérifier l'accès
if (!userHasChannelAccess(userId, channelId)) {
  // ...
}
```

## 🏗️ Structure de Fichiers

Placer les nouveaux fichiers dans la bonne catégorie:

```
src/
├── controllers/  # Contrôleurs REST (couche présentation)
├── middlewares/  # Middlewares Express
├── services/     # Logique métier
├── sockets/      # Socket.io handlers
├── routes/       # Route definitions
├── types/        # Types TypeScript
└── utils/        # Utilitaires et helpers
```

## 🔐 Sécurité

### Points Critiques

- ❌ Ne JAMAIS déchiffrer des messages côté serveur
- ❌ Ne JAMAIS exposer les clés privées
- ❌ Ne JAMAIS logger les données sensibles
- ❌ Toujours valider les inputs (Zod)
- ✅ Toujours utiliser HTTPS en production
- ✅ Toujours vérifier les permissions

### Nouvelles Features de Sécurité

Si vous ajoutez une feature de sécurité:
1. Documenter clairement dans les commentaires
2. Ajouter des tests
3. Documenter dans ARCHITECTURE.md

## 📝 Documentation

Pour chaque nouvelle feature:

1. **Commentaires JSDoc**
```typescript
/**
 * Crée un message chiffré
 * 
 * @param senderId - ID de l'expéditeur
 * @param channelId - ID du canal
 * @param payload - Payload chiffré
 * @returns Le message créé
 * @throws AppError si accès refusé
 */
async function createMessage(
  senderId: string,
  channelId: string,
  payload: MessagePayload
): Promise<Message> {
  // ...
}
```

2. **Mettre à jour [API.md](./API.md)**
3. **Mettre à jour [ARCHITECTURE.md](./ARCHITECTURE.md)** si nécessaire
4. **Ajouter des exemples** dans [docs/](./docs/)

## 🧪 Tests

```bash
# Lancer les tests
npm run test

# Couverture
npm run test:coverage

# Watch mode
npm run test:watch
```

## 🐛 Reporter un Bug

### Créer une Issue

1. Vérifier que le bug n'existe pas déjà
2. Inclure:
   - Description claire du bug
   - Étapes pour reproduire
   - Comportement attendu vs réel
   - Stack trace si disponible
   - Environment (Node version, OS, etc.)

### Exemple

```markdown
## Description
[Description claire du bug]

## Étapes pour reproduire
1. Faire X
2. Faire Y
3. Observer Z

## Comportement attendu
[Devrait faire A]

## Comportement réel
[Fait B à la place]

## Environment
- Node: v18.10.0
- OS: Ubuntu 22.04
- npm: 8.19.2
```

## 💡 Suggestions de Features

Créer une Issue avec le label `enhancement`:

```markdown
## Description
[Description de la feature souhaitée]

## Use case
[Pourquoi est-ce utile?]

## Exemple d'utilisation
[Comment ce serait utilisé?]
```

## 📚 Ressources Utiles

- [ARCHITECTURE.md](./ARCHITECTURE.md) - Vue d'ensemble
- [API.md](./API.md) - Endpoints
- [docs/E2EE.md](./docs/E2EE.md) - Chiffrement
- [TypeScript Handbook](https://www.typescriptlang.org/docs/)
- [Express.js Guide](https://expressjs.com/)
- [Prisma Docs](https://www.prisma.io/docs/)

## ❓ Questions?

- **GitHub Discussions**: [Poser une question](https://github.com/silverteams/api/discussions)
- **Issues**: [Créer une issue](https://github.com/silverteams/api/issues)
- **Email**: dev@silverteams.io

## 📋 Code of Conduct

- Respectez les autres contributeurs
- Soyez constructif et bienveillant
- Pas de spam, pas de promotion personnelle
- Signalez les abus aux mainteneurs

## ✨ Merci!

Vos contributions font de SilverTeams un meilleur projet!

---

**Happy Contributing! 🚀**
