/**
 * One-time cleanup: strips webhook tokens already written in clear to
 * WebhookAuditLog (see audit P22, 2026-09-20, extended by QI15, 2026-10-01).
 *
 * Until P22, `regenerate_token` rows stored `oldToken` / `newToken` in
 * `metadata`, `oldValues` and `newValues`, and `create` rows stored the full
 * webhook `url` (token included) in `metadata`. P22 missed the by far most
 * frequent write: `call` rows (one per webhook invocation, success or not)
 * store `metadata.endpoint = req.originalUrl`, which carries the token —
 * including the CURRENT token after a regeneration, since it's written
 * again on the very next call. The controllers no longer write any of these
 * unredacted; this script scrubs the historical rows so a read of the table
 * (backup, replica, analytics export) can no longer yield a live token.
 *
 * Usage: bun run src/scripts/purge-webhook-tokens-from-audit-log.ts
 */
import { prisma } from '@/lib/prisma.js';
import { Prisma } from '@prisma/client';
import { redactWebhookPath } from '@/middleware/webhookAuth.js';

async function main() {
  const regenerated = await prisma.webhookAuditLog.updateMany({
    where: { action: 'regenerate_token' },
    data: {
      metadata: { purgedAt: new Date().toISOString(), reason: 'audit P22' },
      oldValues: Prisma.DbNull,
      newValues: Prisma.DbNull,
    },
  });
  console.log(`regenerate_token rows scrubbed: ${regenerated.count}`);

  // `create` rows keep their functional metadata (name, permissions…) — only
  // the `url` key is removed.
  const created = await prisma.webhookAuditLog.findMany({
    where: { action: 'create' },
    select: { id: true, metadata: true },
  });
  let scrubbed = 0;
  for (const row of created) {
    const meta = row.metadata;
    if (meta && typeof meta === 'object' && !Array.isArray(meta) && 'url' in meta) {
      const { url: _url, ...rest } = meta as Record<string, unknown>;
      await prisma.webhookAuditLog.update({ where: { id: row.id }, data: { metadata: rest as Prisma.InputJsonObject } });
      scrubbed++;
    }
  }
  console.log(`create rows scrubbed: ${scrubbed}`);

  // `call` rows keep status/message/hasSignature/hasTimestamp — only the
  // token segment of `endpoint` is redacted, in place.
  const calls = await prisma.webhookAuditLog.findMany({
    where: { action: 'call' },
    select: { id: true, metadata: true },
  });
  let callsScrubbed = 0;
  for (const row of calls) {
    const meta = row.metadata;
    if (!meta || typeof meta !== 'object' || Array.isArray(meta) || !('endpoint' in meta)) continue;
    const endpoint = (meta as Record<string, unknown>).endpoint;
    if (typeof endpoint !== 'string') continue;
    const redacted = redactWebhookPath(endpoint);
    if (redacted === endpoint) continue;
    await prisma.webhookAuditLog.update({
      where: { id: row.id },
      data: { metadata: { ...(meta as Record<string, unknown>), endpoint: redacted } as Prisma.InputJsonObject },
    });
    callsScrubbed++;
  }
  console.log(`call rows scrubbed: ${callsScrubbed}`);
}

main()
  .catch((err) => { console.error(err); process.exit(1); })
  .finally(() => prisma.$disconnect());
