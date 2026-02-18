# SilverTeams API - Exemples de requêtes

## Configuration

Remplacez `{token}` par votre token d'authentification Clerk.

```
Authorization: Bearer {token}
Content-Type: application/json
```

## Organizations

### Créer une organisation

```bash
curl -X POST http://localhost:3000/api/orgs \
  -H "Authorization: Bearer {token}" \
  -H "Content-Type: application/json" \
  -d '{
    "name": "Tech Company",
    "logo": "https://example.com/logo.png"
  }'
```

Response :
```json
{
  "id": "clp1234567890",
  "name": "Tech Company",
  "logo": "https://example.com/logo.png",
  "stats": {
    "memberCount": 0,
    "onlineCount": 0
  },
  "config": {
    "maxNotesPerSpace": 1000,
    "maxFileStoragePerSpace": 5368709120,
    "maxUsersPerSpace": 100,
    "maxTotalUsers": 10000
  },
  "home": {
    "categories": [],
    "threads": []
  }
}
```

### Récupérer une organisation

```bash
curl -X GET http://localhost:3000/api/orgs/{orgId} \
  -H "Authorization: Bearer {token}"
```

### Mettre à jour une organisation

```bash
curl -X PATCH http://localhost:3000/api/orgs/{orgId} \
  -H "Authorization: Bearer {token}" \
  -H "Content-Type: application/json" \
  -d '{
    "name": "Tech Company Updated",
    "logo": "https://example.com/logo-new.png"
  }'
```

### Mettre à jour les statistiques

```bash
curl -X PATCH http://localhost:3000/api/orgs/{orgId}/stats \
  -H "Authorization: Bearer {token}" \
  -H "Content-Type: application/json" \
  -d '{
    "memberCount": 42,
    "onlineCount": 15
  }'
```

### Mettre à jour la configuration

```bash
curl -X PATCH http://localhost:3000/api/orgs/{orgId}/config \
  -H "Authorization: Bearer {token}" \
  -H "Content-Type: application/json" \
  -d '{
    "maxNotesPerSpace": 2000,
    "maxTotalUsers": 20000
  }'
```

### Supprimer une organisation

```bash
curl -X DELETE http://localhost:3000/api/orgs/{orgId} \
  -H "Authorization: Bearer {token}"
```

## WorkSpaces

### Créer un espace de travail

```bash
curl -X POST http://localhost:3000/api/spaces/org/{orgId} \
  -H "Authorization: Bearer {token}" \
  -H "Content-Type: application/json" \
  -d '{
    "name": "General",
    "logo": "https://example.com/general.png"
  }'
```

### Récupérer un espace de travail

```bash
curl -X GET http://localhost:3000/api/spaces/{spaceId} \
  -H "Authorization: Bearer {token}"
```

### Lister les espaces d'une organisation

```bash
curl -X GET http://localhost:3000/api/spaces/org/{orgId} \
  -H "Authorization: Bearer {token}"
```

### Mettre à jour un espace

```bash
curl -X PATCH http://localhost:3000/api/spaces/{spaceId} \
  -H "Authorization: Bearer {token}" \
  -H "Content-Type: application/json" \
  -d '{
    "name": "General - Updated"
  }'
```

### Supprimer un espace

```bash
curl -X DELETE http://localhost:3000/api/spaces/{spaceId} \
  -H "Authorization: Bearer {token}"
```

## Categories

### Créer une catégorie (organisation home)

```bash
curl -X POST http://localhost:3000/api/categories/org/{orgId} \
  -H "Authorization: Bearer {token}" \
  -H "Content-Type: application/json" \
  -d '{
    "name": "General",
    "index": 0
  }'
```

### Créer une catégorie (workspace)

```bash
curl -X POST http://localhost:3000/api/categories/space/{spaceId} \
  -H "Authorization: Bearer {token}" \
  -H "Content-Type: application/json" \
  -d '{
    "name": "Announcements",
    "index": 0
  }'
```

### Lister les catégories (organisation)

```bash
curl -X GET http://localhost:3000/api/categories/org/{orgId} \
  -H "Authorization: Bearer {token}"
```

### Lister les catégories (workspace)

```bash
curl -X GET http://localhost:3000/api/categories/space/{spaceId} \
  -H "Authorization: Bearer {token}"
```

### Mettre à jour une catégorie

```bash
curl -X PATCH http://localhost:3000/api/categories/{catId} \
  -H "Authorization: Bearer {token}" \
  -H "Content-Type: application/json" \
  -d '{
    "name": "General - Updated",
    "index": 1
  }'
```

### Supprimer une catégorie

```bash
curl -X DELETE http://localhost:3000/api/categories/{catId} \
  -H "Authorization: Bearer {token}"
```

## Threads

### Créer un thread (organisation home)

```bash
curl -X POST http://localhost:3000/api/threads/org/{orgId} \
  -H "Authorization: Bearer {token}" \
  -H "Content-Type: application/json" \
  -d '{
    "name": "announcements",
    "type": "text",
    "index": 0,
    "categoryId": "{catId}"
  }'
```

### Créer un thread (workspace)

```bash
curl -X POST http://localhost:3000/api/threads/space/{spaceId} \
  -H "Authorization: Bearer {token}" \
  -H "Content-Type: application/json" \
  -d '{
    "name": "general-chat",
    "type": "text",
    "index": 0,
    "categoryId": "{catId}"
  }'
```

### Récupérer un thread

```bash
curl -X GET http://localhost:3000/api/threads/{threadId} \
  -H "Authorization: Bearer {token}"
```

### Lister les threads (organisation)

```bash
curl -X GET http://localhost:3000/api/threads/org/{orgId} \
  -H "Authorization: Bearer {token}"
```

### Lister les threads (workspace)

```bash
curl -X GET http://localhost:3000/api/threads/space/{spaceId} \
  -H "Authorization: Bearer {token}"
```

### Mettre à jour un thread

```bash
curl -X PATCH http://localhost:3000/api/threads/{threadId} \
  -H "Authorization: Bearer {token}" \
  -H "Content-Type: application/json" \
  -d '{
    "name": "general-discussion",
    "index": 1
  }'
```

### Supprimer un thread

```bash
curl -X DELETE http://localhost:3000/api/threads/{threadId} \
  -H "Authorization: Bearer {token}"
```

## Messages

### Envoyer un message

```bash
curl -X POST http://localhost:3000/api/messages \
  -H "Authorization: Bearer {token}" \
  -H "Content-Type: application/json" \
  -d '{
    "threadId": "{threadId}",
    "content": "encrypted_content_here",
    "nonce": "nonce_value"
  }'
```

### Récupérer l'historique des messages

```bash
curl -X GET "http://localhost:3000/api/threads/{threadId}?limit=50&offset=0" \
  -H "Authorization: Bearer {token}"
```

Response :
```json
{
  "messages": [
    {
      "id": "msg_123",
      "threadId": "thread_123",
      "senderId": "user_123",
      "content": "encrypted_content",
      "nonce": "nonce_value",
      "createdAt": "2024-02-18T10:30:00Z",
      "updatedAt": "2024-02-18T10:30:00Z"
    }
  ],
  "pagination": {
    "total": 150,
    "limit": 50,
    "offset": 0
  }
}
```

### Récupérer un message spécifique

```bash
curl -X GET http://localhost:3000/api/messages/message/{messageId} \
  -H "Authorization: Bearer {token}"
```

### Modifier un message

```bash
curl -X PATCH http://localhost:3000/api/messages/message/{messageId} \
  -H "Authorization: Bearer {token}" \
  -H "Content-Type: application/json" \
  -d '{
    "content": "updated_encrypted_content",
    "nonce": "new_nonce"
  }'
```

### Supprimer un message

```bash
curl -X DELETE http://localhost:3000/api/messages/message/{messageId} \
  -H "Authorization: Bearer {token}"
```

## Users

### Récupérer le profil utilisateur courant

```bash
curl -X GET http://localhost:3000/api/users/me \
  -H "Authorization: Bearer {token}"
```

### Récupérer un profil utilisateur

```bash
curl -X GET http://localhost:3000/api/users/{userId} \
  -H "Authorization: Bearer {token}"
```

### Mettre à jour la clé publique de l'utilisateur

```bash
curl -X PATCH http://localhost:3000/api/users/me/publicKey \
  -H "Authorization: Bearer {token}" \
  -H "Content-Type: application/json" \
  -d '{
    "publicKey": "-----BEGIN PUBLIC KEY-----\nMIIBIjANBg...\n-----END PUBLIC KEY-----"
  }'
```

## Codes d'erreur

- `200` : OK
- `201` : Created
- `204` : No Content
- `400` : Bad Request (validation error)
- `401` : Unauthorized (invalid token)
- `403` : Forbidden (no permission)
- `404` : Not Found
- `500` : Internal Server Error
