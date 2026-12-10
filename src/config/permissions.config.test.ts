import { describe, expect, test } from 'bun:test';
import {
  expandPermissionInput,
  normalizeOverrides,
  normalizePermissionValues,
  ORG_PERMISSION_KEYS,
  SPACE_PERMISSION_KEYS,
  SYSTEM_ROLE_DEFAULTS,
} from './permissions.config.js';

describe('anciennes clés FOLDER_* / CONTENT_DELETE', () => {
  test('lues au format actuel', () => {
    const values = normalizePermissionValues([
      { permission: 'FOLDER_CREATE', value: 'ALLOW' },
      { permission: 'FOLDER_MANAGE', value: 'DENY' },
      { permission: 'FOLDER_DELETE', value: 'DENY' },
      { permission: 'CONTENT_DELETE', value: 'ALLOW' },
      { permission: 'WRITE', value: 'ALLOW' },
    ]);
    expect(values.THREAD_CREATE).toBe('ALLOW');
    expect(values.THREAD_CREATE_PRIVATE).toBe('ALLOW');
    expect(values.THREAD_MANAGE).toBe('DENY');
    expect(values.CATEGORY_MANAGE).toBe('DENY');
    expect(values.FILE_ORGANIZE).toBe('DENY');
    expect(values.MESSAGE_DELETE).toBe('ALLOW');
    expect(values.TASK_CREATE).toBe('ALLOW');
    // DENY l'emporte quand deux anciennes clés alimentent la même.
    expect(values.FILE_DELETE).toBe('DENY');
  });

  test('une nouvelle clé écrite masque l’ancienne', () => {
    const values = normalizePermissionValues([
      { permission: 'FOLDER_CREATE', value: 'ALLOW' },
      { permission: 'THREAD_CREATE_PRIVATE', value: 'DENY' },
    ]);
    expect(values.THREAD_CREATE).toBe('ALLOW');
    expect(values.THREAD_CREATE_PRIVATE).toBe('DENY');
  });

  test('entrée d’un ancien client convertie, sans écraser une nouvelle clé explicite', () => {
    expect(expandPermissionInput({ FOLDER_DELETE: 'ALLOW', THREAD_DELETE: 'DENY' })).toEqual({
      THREAD_DELETE: 'DENY',
      FILE_DELETE: 'ALLOW',
    });
  });
});

describe('portée des surcharges', () => {
  test('une permission d’organisation ne se redéfinit pas dans un space', () => {
    const overrides = normalizeOverrides([
      { roleId: 'r1', userId: null, permission: 'ORG_ROLES', value: 'ALLOW' },
      { roleId: 'r1', userId: null, permission: 'SPACE_CREATE', value: 'ALLOW' },
      { roleId: 'r1', userId: null, permission: 'FOLDER_CREATE', value: 'DENY' },
    ], 'space');
    expect(overrides.map(o => o.permission).sort()).toEqual(['THREAD_CREATE', 'THREAD_CREATE_PRIVATE']);
  });

  test('un fichier n’accepte que son sous-ensemble', () => {
    const overrides = normalizeOverrides([
      { roleId: null, userId: 'u1', permission: 'READ', value: 'DENY' },
      { roleId: null, userId: 'u1', permission: 'THREAD_CREATE', value: 'DENY' },
    ], 'file');
    expect(overrides).toEqual([{ roleId: null, userId: 'u1', permission: 'READ', value: 'DENY' }]);
  });

  test('les deux niveaux partagent toutes les clés, sans recouvrement', () => {
    expect(ORG_PERMISSION_KEYS).toContain('SPACE_CREATE');
    expect(SPACE_PERMISSION_KEYS).not.toContain('SPACE_CREATE');
    expect(ORG_PERMISSION_KEYS.some(k => SPACE_PERMISSION_KEYS.includes(k))).toBe(false);
  });
});

test('MEMBER garde ses droits d’avant la refonte', () => {
  const m = SYSTEM_ROLE_DEFAULTS.MEMBER!;
  expect([m.THREAD_CREATE, m.THREAD_CREATE_PRIVATE, m.UPLOAD, m.TASK_CREATE, m.WRITE]).toEqual(['ALLOW', 'ALLOW', 'ALLOW', 'ALLOW', 'ALLOW']);
  expect([m.THREAD_MANAGE, m.FILE_ORGANIZE, m.FILE_DELETE, m.MESSAGE_DELETE, m.SPACE_PERMISSIONS]).toEqual(['DENY', 'DENY', 'DENY', 'DENY', 'DENY']);
});

test('MESSAGE_PIN : réservée par défaut aux administrateurs', () => {
  expect(SYSTEM_ROLE_DEFAULTS.OWNER.MESSAGE_PIN).toBe('ALLOW');
  expect(SYSTEM_ROLE_DEFAULTS.ADMIN.MESSAGE_PIN).toBe('ALLOW');
  expect(SYSTEM_ROLE_DEFAULTS.MEMBER.MESSAGE_PIN).toBe('DENY');
  expect(SYSTEM_ROLE_DEFAULTS.GUEST.MESSAGE_PIN).toBe('DENY');
  expect(SPACE_PERMISSION_KEYS).toContain('MESSAGE_PIN');
});
