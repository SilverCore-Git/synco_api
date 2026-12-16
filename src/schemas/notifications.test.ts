import { describe, expect, test } from 'bun:test';
import { ListNotificationsSchema } from './notifications.js';

describe('ListNotificationsSchema', () => {
  test('read arrive en texte dans la query string', () => {
    expect(ListNotificationsSchema.parse({ read: 'false' }).read).toBe(false);
    expect(ListNotificationsSchema.parse({ read: 'true' }).read).toBe(true);
    expect(ListNotificationsSchema.parse({}).read).toBeUndefined();
    expect(() => ListNotificationsSchema.parse({ read: 'oui' })).toThrow();
  });

  test('types : liste de types séparés par des virgules', () => {
    expect(ListNotificationsSchema.parse({ types: 'EVENT_INVITE, INVITATION' }).types).toEqual(['EVENT_INVITE', 'INVITATION']);
    expect(ListNotificationsSchema.parse({}).types).toBeUndefined();
    expect(() => ListNotificationsSchema.parse({ types: 'MESSAGE,PAS_UN_TYPE' })).toThrow();
  });
});
