#!/bin/bash

# ==============================================================================
# Script de setup local pour Synco
# ==============================================================================
set -e

# Couleurs pour l'affichage
GREEN='\03---0;32m'
BLUE='\03---0;34m'
YELLOW='\03---1;33m'
RED='\03---0;31m'
NC='\03---0m'

echo -e "${BLUE}==========================================${NC}"
echo -e "${BLUE}  Initialisation de l'environnement Synco ${NC}"
echo -e "${BLUE}==========================================${NC}"

# 1. Vérification des dépendances système
if ! command -v docker &> /dev/null; then
    echo -e "${RED}Erreur : Docker n'est pas installé.${NC}"
    exit 1
fi
if ! command -v npm &> /dev/null; then
    echo -e "${RED}Erreur : NodeJS/NPM n'est pas installé.${NC}"
    exit 1
fi
if ! command -v openssl &> /dev/null; then
    echo -e "${RED}Erreur : OpenSSL n'est pas installé.${NC}"
    exit 1
fi

# 2. Configuration de l'API (.env)
echo -e "\n${YELLOW}[1/4] Configuration de l'API...${NC}"
cd "$(dirname "$0")"

if [ ! -f .env ]; then
    echo -e "Création du fichier .env pour l'API..."
    cp .env.example .env
    
    # Génération des clés de sécurité. SYNCO_WEBHOOK_MASTER_KEY et
    # SYNCO_GOOGLE_OAUTH_MASTER_KEY doivent décoder en exactement 32 octets
    # (voir webhookCrypto.ts / googleCalendarCrypto.ts) : `rand -base64 32`,
    # pas `-hex 16` qui ne produit que 16 octets (audit QI12).
    PRISMA_KEY=$(openssl rand -hex 32)
    WEBHOOK_KEY=$(openssl rand -base64 32)
    GOOGLE_OAUTH_KEY=$(openssl rand -base64 32)

    # Remplacement dans le fichier .env (compatibilité Linux/macOS). Les
    # anciennes cibles (SYNCO_WEBHOOK_MASTER_KEY="sss", FM_ENCRYPT_KEY=str)
    # ne correspondaient à aucune ligne réelle de .env.example : la clé
    # webhook générée n'était donc jamais écrite, et FM_ENCRYPT_KEY n'existe
    # pas dans ce projet (audit QI12).
    if [[ "$OSTYPE" == "darwin"* ]]; then
        sed -i '' "s/PRISMA_FIELD_ENCRYPTION_KEY=\"\"/PRISMA_FIELD_ENCRYPTION_KEY=\"$PRISMA_KEY\"/g" .env
        sed -i '' "s/SYNCO_WEBHOOK_MASTER_KEY=\"\"/SYNCO_WEBHOOK_MASTER_KEY=\"$WEBHOOK_KEY\"/g" .env
        sed -i '' "s/SYNCO_GOOGLE_OAUTH_MASTER_KEY=\"\"/SYNCO_GOOGLE_OAUTH_MASTER_KEY=\"$GOOGLE_OAUTH_KEY\"/g" .env
    else
        sed -i "s/PRISMA_FIELD_ENCRYPTION_KEY=\"\"/PRISMA_FIELD_ENCRYPTION_KEY=\"$PRISMA_KEY\"/g" .env
        sed -i "s/SYNCO_WEBHOOK_MASTER_KEY=\"\"/SYNCO_WEBHOOK_MASTER_KEY=\"$WEBHOOK_KEY\"/g" .env
        sed -i "s/SYNCO_GOOGLE_OAUTH_MASTER_KEY=\"\"/SYNCO_GOOGLE_OAUTH_MASTER_KEY=\"$GOOGLE_OAUTH_KEY\"/g" .env
    fi
    echo -e "${GREEN}Fichier .env de l'API configuré avec succès !${NC}"
else
    echo -e "Le fichier .env de l'API existe déjà. On le conserve."
fi

# 3. Démarrage de Docker (Base de données PostgreSQL)
echo -e "\n${YELLOW}[2/4] Démarrage de la base de données PostgreSQL via Docker...${NC}"
docker compose up -d

echo -e "Attente de la base de données..."
sleep 5 # Attendre que postgres s'initialise

# 4. Installation des dépendances et synchronisation DB
echo -e "\n${YELLOW}[3/4] Installation des dépendances API & DB...${NC}"
npm install

echo -e "Application du schéma de base de données (Prisma)..."
npx prisma db push
npx prisma generate

# 5. Configuration de l'Application Front-end (.env)
echo -e "\n${YELLOW}[4/4] Configuration du Front-end (App)...${NC}"
cd ../synco_app

if [ ! -f .env ]; then
    echo -e "Création du fichier .env pour l'App..."
    cp .env.example .env
    echo -e "${GREEN}Fichier .env de l'App configuré !${NC}"
else
    echo -e "Le fichier .env de l'App existe déjà."
fi

echo -e "Installation des dépendances du Front-end..."
npm install

# Fin
echo -e "\n${GREEN}==========================================${NC}"
echo -e "${GREEN}      Installation terminée avec succès !   ${NC}"
echo -e "${GREEN}==========================================${NC}"
echo -e "Pour démarrer les serveurs de développement :"
echo -e "1. Dans un premier terminal (API) :"
echo -e "   cd synco_api && npm run dev"
echo -e "2. Dans un second terminal (App) :"
echo -e "   cd synco_app && npm run dev\n"
