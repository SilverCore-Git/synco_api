import { describe, expect, test } from 'bun:test';
import { POLL_LIMITS, isPollOpen, normalizeVoteSelection, parsePollCreate, pollCreateData, summarizePoll, myVotesOf, type PollRow } from './pollLogic.js';

const NOW = new Date('2026-12-22T12:00:00Z');
const opt = (n: number) => Array.from({ length: n }, (_, i) => ({ label: `c${i}`, iv: `iv${i}` }));

describe('parsePollCreate', () => {
    test('valeurs par défaut : votes visibles, choix unique, sans « Autre », sans fin', () => {
        const r = parsePollCreate({ options: opt(2) }, NOW);
        expect(r).toEqual({ ok: true, data: { options: opt(2), anonymous: false, multipleChoice: false, allowOther: false, endsAt: null } });
    });

    test('bornes du nombre d\'options', () => {
        expect(parsePollCreate({ options: opt(1) }, NOW).ok).toBe(false);
        expect(parsePollCreate({ options: opt(POLL_LIMITS.maxOptions) }, NOW).ok).toBe(true);
        expect(parsePollCreate({ options: opt(POLL_LIMITS.maxOptions + 1) }, NOW).ok).toBe(false);
    });

    test('fin dans le futur et à moins d\'un an', () => {
        expect(parsePollCreate({ options: opt(2), endsAt: '2026-12-22T11:59:00Z' }, NOW).ok).toBe(false);
        expect(parsePollCreate({ options: opt(2), endsAt: '2028-01-01T00:00:00Z' }, NOW).ok).toBe(false);
        const r = parsePollCreate({ options: opt(2), endsAt: '2026-12-24T18:00:00+01:00' }, NOW);
        expect(r.ok && r.data.endsAt?.toISOString()).toBe('2026-12-24T17:00:00.000Z');
    });

    test('champ inconnu ou option mal formée refusés', () => {
        expect(parsePollCreate({ options: opt(2), creatorId: 'x' }, NOW).ok).toBe(false);
        expect(parsePollCreate({ options: [{ label: '', iv: 'a' }, { label: 'b', iv: 'b' }] }, NOW).ok).toBe(false);
        expect(parsePollCreate(null, NOW).ok).toBe(false);
    });
});

test('pollCreateData garde l\'ordre et la version de clé', () => {
    const d = pollCreateData({ options: opt(3), anonymous: true, multipleChoice: false, allowOther: true, endsAt: null }, 'u1', 4);
    expect(d.options.create.map(o => [o.position, o.label, o.keyVersion, o.authorId])).toEqual([[0, 'c0', 4, 'u1'], [1, 'c1', 4, 'u1'], [2, 'c2', 4, 'u1']]);
});

test('isPollOpen : clôture et date de fin', () => {
    expect(isPollOpen({ closedAt: null, endsAt: null }, NOW)).toBe(true);
    expect(isPollOpen({ closedAt: NOW, endsAt: null }, NOW)).toBe(false);
    expect(isPollOpen({ closedAt: null, endsAt: NOW }, NOW)).toBe(false);
    expect(isPollOpen({ closedAt: null, endsAt: new Date(NOW.getTime() + 1) }, NOW)).toBe(true);
});

describe('normalizeVoteSelection', () => {
    const ids = new Set(['a', 'b', 'c']);
    test('choix unique', () => {
        expect(normalizeVoteSelection(['a'], false, ids)).toEqual({ ok: true, data: ['a'] });
        expect(normalizeVoteSelection([], false, ids)).toEqual({ ok: true, data: [] });
        expect(normalizeVoteSelection(['a', 'b'], false, ids).ok).toBe(false);
        expect(normalizeVoteSelection(['a', 'a'], false, ids)).toEqual({ ok: true, data: ['a'] });
    });
    test('vote multiple, option inconnue, type invalide', () => {
        expect(normalizeVoteSelection(['a', 'c'], true, ids)).toEqual({ ok: true, data: ['a', 'c'] });
        expect(normalizeVoteSelection(['z'], true, ids).ok).toBe(false);
        expect(normalizeVoteSelection('a', true, ids).ok).toBe(false);
        expect(normalizeVoteSelection([1], true, ids).ok).toBe(false);
    });
});

describe('summarizePoll', () => {
    const base: PollRow = {
        id: 'p', messageId: 'm', dmMessageId: null, creatorId: 'u1', anonymous: false, multipleChoice: true,
        allowOther: true, endsAt: null, closedAt: null, createdAt: NOW,
    };
    const options = [
        { id: 'b', label: 'B', iv: 'ivb', keyVersion: null, isOther: false, position: 1 },
        { id: 'a', label: 'A', iv: 'iva', keyVersion: 2, isOther: false, position: 0 },
        { id: 'o', label: 'O', iv: 'ivo', keyVersion: 3, isOther: true, position: 2 },
    ];
    const at = (s: number) => new Date(NOW.getTime() + s * 1000);
    const votes = [
        { optionId: 'a', userId: 'u1', createdAt: at(1) },
        { optionId: 'a', userId: 'u2', createdAt: at(2) },
        { optionId: 'a', userId: 'u3', createdAt: at(3) },
        { optionId: 'a', userId: 'u4', createdAt: at(4) },
        { optionId: 'b', userId: 'u1', createdAt: at(5) },
    ];

    test('ordre, décomptes, votants distincts, aperçu des derniers votants', () => {
        const s = summarizePoll(base, options, votes);
        expect(s.kind).toBe('thread');
        expect(s.totalVoters).toBe(4);
        expect(s.options.map(o => [o.id, o.count])).toEqual([['a', 4], ['b', 1], ['o', 0]]);
        expect(s.options[0]!.voters).toEqual(['u4', 'u3', 'u2']);
        expect(s.options[0]!.keyVersion).toBe(2);
        expect(myVotesOf(votes, 'u1')).toEqual(['a', 'b']);
    });

    test('anonyme : aucun identifiant de votant dans l\'état', () => {
        const s = summarizePoll({ ...base, anonymous: true }, options, votes);
        expect(s.options.every(o => o.voters === undefined)).toBe(true);
        expect(JSON.stringify(s)).not.toMatch(/u[234]/);
    });

    test('MP', () => {
        const s = summarizePoll({ ...base, messageId: null, dmMessageId: 'd' }, options, []);
        expect([s.kind, s.messageId, s.totalVoters]).toEqual(['dm', 'd', 0]);
    });
});
