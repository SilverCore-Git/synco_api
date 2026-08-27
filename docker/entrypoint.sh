#!/bin/sh
set -e

if [ -f "prisma/schema.prisma" ]; then
  echo "[entrypoint] prisma generate..."
  bunx prisma generate

  echo "[entrypoint] prisma migrate deploy..."
  bunx prisma migrate deploy
fi

exec "$@"
