import { describe, test, expect } from 'bun:test';
import {
  parseStoredProfile, profileForOrg, profileHeadline, publicProfileFields, sanitizeProfile, userProfileSchema,
  type UserProfile,
} from './userProfile.js';

const profile: UserProfile = {
  version: 1,
  blocks: [
    { id: 'b1', type: 'skills', orgIds: null, items: [{ id: 's1', label: 'Vue' }] },
    { id: 'b2', type: 'positions', orgIds: ['orgA'], items: [{ id: 'p1', title: 'Lead dev', primary: true }] },
    { id: 'b3', type: 'positions', orgIds: ['orgB'], items: [{ id: 'p2', title: 'Consultant' }] },
  ],
};

describe('profileForOrg', () => {
  test('un membre de A ne voit ni les blocs de B, ni donc l’existence de B', () => {
    const visible = profileForOrg(profile, 'orgA');
    expect(visible.blocks.map(b => b.id)).toEqual(['b1', 'b2']);
    expect(JSON.stringify(visible)).not.toContain('orgB');
  });

  test('un bloc partagé entre A et B, lu depuis A, ne révèle pas B', () => {
    const shared: UserProfile = {
      version: 1,
      blocks: [{ id: 'b', type: 'positions', orgIds: ['orgA', 'orgB'], items: [{ id: 'p', title: 'Dev' }] }],
    };
    const visible = profileForOrg(shared, 'orgA');
    expect(visible.blocks[0]!.orgIds).toEqual(['orgA']);
    expect(JSON.stringify(visible)).not.toContain('orgB');
  });

  test('sans org, seuls les blocs visibles partout passent', () => {
    expect(profileForOrg(profile, null).blocks.map(b => b.id)).toEqual(['b1']);
  });
});

describe('profileHeadline', () => {
  test('le titre suit le poste principal visible dans l’org', () => {
    expect(publicProfileFields({ profile: JSON.stringify(profile) }, 'orgA').job).toBe('Lead dev');
    expect(publicProfileFields({ profile: JSON.stringify(profile) }, 'orgB').job).toBe('Consultant');
    expect(publicProfileFields({ profile: JSON.stringify(profile) }, null).job).toBeNull();
  });
});

describe('parseStoredProfile', () => {
  test('un ancien `job` devient un bloc Poste visible partout', () => {
    const p = parseStoredProfile(null, 'Comptable');
    expect(p.blocks).toHaveLength(1);
    expect(p.blocks[0]!.orgIds).toBeNull();
    expect(profileHeadline(p)).toBe('Comptable');
  });

  test('un profil illisible ne fait pas échouer la lecture', () => {
    expect(parseStoredProfile('{pas du json', null).blocks).toEqual([]);
  });
});

describe('sanitizeProfile', () => {
  test('retire les orgs dont l’utilisateur n’est pas membre et les blocs vides', () => {
    const clean = sanitizeProfile({
      version: 1,
      blocks: [
        { id: 'b1', type: 'positions', orgIds: ['orgA', 'orgZ'], items: [{ id: 'p1', title: 'Dev' }] },
        { id: 'b2', type: 'skills', orgIds: null, items: [] },
      ],
    }, ['orgA']);
    expect(clean.blocks).toHaveLength(1);
    expect(clean.blocks[0]!.orgIds).toEqual(['orgA']);
  });
});

describe('userProfileSchema', () => {
  test('refuse un lien javascript:', () => {
    const r = userProfileSchema.safeParse({
      version: 1,
      blocks: [{ id: 'b', type: 'links', orgIds: null, items: [{ id: 'l', label: 'x', url: 'javascript:alert(1)' }] }],
    });
    expect(r.success).toBe(false);
  });

  test('refuse une icône de lien hors format', () => {
    const r = userProfileSchema.safeParse({
      version: 1,
      blocks: [{ id: 'b', type: 'links', orgIds: null, items: [{ id: 'l', label: 'x', url: 'https://a.fr', icon: 'github" onmouseover="x' }] }],
    });
    expect(r.success).toBe(false);
  });

  test('accepte un projet sans lien', () => {
    const r = userProfileSchema.safeParse({
      version: 1,
      blocks: [{ id: 'b', type: 'projects', orgIds: null, items: [{ id: 'p', name: 'Refonte', url: '', role: '' }] }],
    });
    expect(r.success).toBe(true);
  });
});
