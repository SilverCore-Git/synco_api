import { prisma } from '@/lib/prisma.js';
import { resealMemoryKeyOp } from '@/services/ai/memory/memoryService.js';
import { verifyIdentitySignature } from '@/utils/identitySig.js';
import { isPqSealed } from '@/utils/sealFormat.js';

/**
 * Clés qu'un utilisateur a scellées pour lui-même : mémoire de l'agent (`MK`), tableaux blancs (`WK`), conversations
 * du runtime (`CK`) et clé de session IA. Elles n'ont jamais quitté son compte : après une rotation d'identité, son
 * appareil les rescelle vers la nouvelle clé (spéc v5, inventaire §4.5) au lieu d'en tirer d'autres. Version et valeur
 * inchangées ; seuls le scellé et, quand elle existe, l'enveloppe FC4 (signée par la nouvelle identité) changent.
 */
export type PersonalKeyKind = 'memory' | 'whiteboard' | 'ai' | 'conversation';

export interface PersonalKey {
  kind: PersonalKeyKind;
  ref: string;
  orgId: string;
  version: number;
  encryptedKey: string;
  creatorId: string | null;
  commitment: string | null;
  signature: string | null;
  /** `conversation` seulement : contexte de l'enveloppe (2 = `aiconv:<org>:<session>`). */
  envelopeCtxVersion?: number | null;
}

/** Conversations par page ; les autres clés (une poignée par organisation) viennent toutes avec la première. */
export const CONVERSATION_PAGE = 100;

export async function listPersonalKeys(userId: string, opts: { all: boolean; cursor?: string }): Promise<{ keys: PersonalKey[]; next: string | null }> {
  const keys: PersonalKey[] = [];
  if (opts.cursor === undefined) {
    const [memory, boards, ai] = await Promise.all([
      prisma.aiMemoryKey.findMany({ where: { userId } }),
      prisma.whiteboardKey.findMany({ where: { userId } }),
      prisma.aiSessionKey.findMany({ where: { userId } }),
    ]);
    for (const k of memory) keys.push({ kind: 'memory', ref: k.orgId, orgId: k.orgId, version: k.mkVersion, encryptedKey: k.encryptedKey, creatorId: userId, commitment: k.commitment, signature: k.signature });
    for (const k of boards) keys.push({ kind: 'whiteboard', ref: k.orgId, orgId: k.orgId, version: k.wkVersion, encryptedKey: k.encryptedKey, creatorId: userId, commitment: null, signature: null });
    for (const k of ai) keys.push({ kind: 'ai', ref: k.orgId, orgId: k.orgId, version: k.version, encryptedKey: k.encryptedKey, creatorId: k.creatorId, commitment: k.commitment, signature: k.signature });
  }
  const page = await prisma.aiConversationKey.findMany({
    where: { userId, ...(opts.cursor ? { id: { gt: opts.cursor } } : {}) },
    orderBy: { id: 'asc' },
    take: CONVERSATION_PAGE,
    include: { session: { select: { orgId: true } } },
  });
  for (const k of page) {
    keys.push({
      kind: 'conversation', ref: k.sessionId, orgId: k.session.orgId, version: k.version, encryptedKey: k.encryptedKey,
      creatorId: k.creatorId, commitment: k.commitment, signature: k.signature, envelopeCtxVersion: k.envelopeCtxVersion,
    });
  }
  return {
    keys: opts.all ? keys : keys.filter((k) => !isPqSealed(k.encryptedKey)),
    next: page.length === CONVERSATION_PAGE ? page[page.length - 1]!.id : null,
  };
}

export interface ResealItem { kind: PersonalKeyKind; ref: string; version: number; encryptedKey: string; commitment?: string; signature?: string }

export type ResealResult = { ok: true; resealed: number } | { ok: false; error: 'envelope_required' | 'invalid_envelope'; item: number };

const envelopeCtx = (userId: string, item: ResealItem, orgId: string): string => {
  switch (item.kind) {
    case 'memory': return `aimem:${item.ref}:${userId}`;
    case 'ai': return `ai:${item.ref}`;
    case 'whiteboard': return `wb:${item.ref}:${userId}`;
    case 'conversation': return `aiconv:${orgId}:${item.ref}`;
  }
};

/**
 * Remplace les scellés donnés, tous ou aucun. L'enveloppe FC4 est vérifiée contre l'identité v5 du compte ; elle est
 * obligatoire pour `MK` (jamais acceptée sans elle à la lecture) et facultative ailleurs : une copie dont l'appareil n'a
 * pas pu prouver l'origine garde son ancienne enveloppe. Une clé effacée entre-temps est ignorée.
 */
export async function resealPersonalKeys(userId: string, identity: string, items: ResealItem[]): Promise<ResealResult> {
  const sessions = await prisma.aiChatSession.findMany({
    where: { userId, id: { in: items.filter((i) => i.kind === 'conversation').map((i) => i.ref) } }, select: { id: true, orgId: true },
  });
  const orgOf = new Map(sessions.map((s) => [s.id, s.orgId]));
  for (const [i, item] of items.entries()) {
    const signed = item.commitment !== undefined && item.signature !== undefined;
    if (!signed && (item.commitment !== undefined || item.signature !== undefined || item.kind === 'memory')) return { ok: false, error: 'envelope_required', item: i };
    if (!signed) continue;
    const orgId = item.kind === 'conversation' ? orgOf.get(item.ref) : item.ref;
    if (!orgId) continue;
    const message = new TextEncoder().encode(`synco-key-envelope-v1|${envelopeCtx(userId, item, orgId)}|${item.version}|${item.commitment}`);
    if (item.kind === 'whiteboard' || !(await verifyIdentitySignature(identity, item.signature!, message, 'keyEnvelope'))) return { ok: false, error: 'invalid_envelope', item: i };
  }
  const counts = await prisma.$transaction(items.map((item) => {
    const envelope = item.commitment !== undefined ? { commitment: item.commitment, signature: item.signature! } : {};
    const { encryptedKey, version, ref } = item;
    switch (item.kind) {
      case 'memory': return resealMemoryKeyOp(prisma, userId, ref, version, { encryptedKey, ...envelope });
      case 'whiteboard': return prisma.whiteboardKey.updateMany({ where: { userId, orgId: ref, wkVersion: version }, data: { encryptedKey } });
      case 'ai': return prisma.aiSessionKey.updateMany({ where: { userId, orgId: ref, version }, data: { encryptedKey, ...envelope, ...(item.commitment !== undefined ? { creatorId: userId } : {}) } });
      case 'conversation': return prisma.aiConversationKey.updateMany({
        where: { userId, sessionId: ref, version },
        data: { encryptedKey, ...envelope, ...(item.commitment !== undefined ? { creatorId: userId, envelopeCtxVersion: 2 } : {}) },
      });
    }
  }));
  return { ok: true, resealed: counts.reduce((n, c) => n + c.count, 0) };
}
