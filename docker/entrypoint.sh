#!/bin/sh
set -e

if [ -f "prisma/schema.prisma" ]; then
  echo "[entrypoint] prisma generate..."
  bunx prisma generate

  # Le projet n'a pas de migrations (prisma db push) : `migrate deploy`
  # échouait en P3005 sur toute base non vide. Sans --accept-data-loss, un
  # changement destructif fait échouer le démarrage au lieu d'effacer.
  echo "[entrypoint] prisma db push..."
  bunx prisma db push --skip-generate
fi

exec "$@"
