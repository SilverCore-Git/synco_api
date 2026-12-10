import { describe, expect, test } from 'bun:test';
import { evictFromCallsWith, type CallRoomClient } from './LiveKit.js';

/** Rotation des clés (docs/plan/14 §4.2, PC120) : le retiré sort des appels en cours de ses anciens salons. */
describe('evictFromCallsWith', () => {
    function fake(active: string[], present: Record<string, string[]>) {
        const removed: string[] = [];
        const listed: string[][] = [];
        const client: CallRoomClient = {
            listRooms: async (names) => { listed.push(names ?? []); return (names ?? []).filter((n) => active.includes(n)).map((name) => ({ name })); },
            removeParticipant: async (room, identity) => {
                if (!present[room]?.includes(identity)) throw new Error('not_found');
                removed.push(`${room}:${identity}`);
            },
        };
        return { client, removed, listed };
    }

    test('sort le retiré des seules salles actives où il est présent', async () => {
        const f = fake(['t1', 't2'], { t1: ['u1', 'u2'], t2: ['u2'] });
        expect(await evictFromCallsWith(f.client, ['t1', 't2', 't3'], ['u1'])).toBe(1);
        expect(f.removed).toEqual(['t1:u1']);
    });

    test('rien à faire sans salle ni retiré, et les salles sont listées par lots de 100', async () => {
        const f = fake([], {});
        expect(await evictFromCallsWith(f.client, [], ['u1'])).toBe(0);
        expect(await evictFromCallsWith(f.client, ['t1'], [])).toBe(0);
        const rooms = Array.from({ length: 250 }, (_, i) => `r${i}`);
        await evictFromCallsWith(f.client, rooms, ['u1']);
        expect(f.listed.map((l) => l.length)).toEqual([100, 100, 50]);
    });
});
