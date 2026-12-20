import { describe, expect, it } from 'bun:test';
import {
  getAniListAuthUrl,
  getSimklAuthUrl,
  isCustomUser,
  resolveDefaultUser,
  resolveTargetUsername,
} from './auth.store.utils';

describe('AuthStore Utils', () => {
  describe('isCustomUser', () => {
    it('returns true when user is __custom__', () => {
      expect(isCustomUser('__custom__')).toBe(true);
    });

    it('returns false for regular users', () => {
      expect(isCustomUser('1:p-owner')).toBe(false);
      expect(isCustomUser('')).toBe(false);
    });
  });

  describe('resolveTargetUsername', () => {
    it('returns trimmed custom key when custom user is selected', () => {
      expect(resolveTargetUsername('__custom__', '  1:p-custom  ')).toBe('1:p-custom');
    });

    it('returns selected profile key directly when not custom user', () => {
      expect(resolveTargetUsername('1:p-owner', 'bob')).toBe('1:p-owner');
    });
  });

  describe('resolveDefaultUser', () => {
    it('returns first Silo profile key if none is currently selected', () => {
      const siloProfiles = [
        { id: '1:p-owner', name: 'daniel' },
        { id: '1:p-kids', name: 'daniel (Kids)' },
      ];
      expect(resolveDefaultUser('', siloProfiles)).toBe('1:p-owner');
    });

    it('preserves currently selected profile key if already set', () => {
      const siloProfiles = [{ id: '1:p-owner', name: 'daniel' }];
      expect(resolveDefaultUser('2:p-alice', siloProfiles)).toBe('2:p-alice');
    });

    it('returns empty string if no Silo profiles available and none selected', () => {
      expect(resolveDefaultUser('', [])).toBe('');
      expect(resolveDefaultUser('', undefined)).toBe('');
    });
  });

  describe('URL Generators', () => {
    it('generates correct Simkl login URL with URI encoding', () => {
      expect(getSimklAuthUrl('1:p-owner')).toBe('/auth/login?username=1%3Ap-owner');
    });

    it('generates correct AniList login URL with URI encoding', () => {
      expect(getAniListAuthUrl('1:p kids')).toBe('/auth/anilist/login?username=1%3Ap%20kids');
    });
  });
});
