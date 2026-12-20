import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { defaultSiloClient } from '../silo';
import { appConfig, formatTomlKey, saveAniListUserToken, saveUserToken } from './config';

describe('Web Auth Endpoints & Config Persistence', () => {
  let originalConfig: any;

  beforeEach(() => {
    originalConfig = JSON.parse(JSON.stringify(appConfig));
    appConfig.silo = {
      url: 'http://silo-mock:8080',
      api_key: 'sa_mock_key',
    };
    appConfig.simkl.client_id = 'mock-client-id';
    appConfig.simkl.client_secret = 'mock-client-secret';
    appConfig.simkl.redirect_uri = 'http://localhost:3000/auth/callback';
    appConfig.simkl.users = {
      testuser: 'test-token-123',
    };
    appConfig.anilist = {
      client_id: 'mock-anilist-id',
      client_secret: 'mock-anilist-secret',
      redirect_uri: 'http://localhost:3000/auth/anilist/callback',
      users: {
        testuser: 'anilist-token-123',
      },
    };
    defaultSiloClient.clearCache();
  });

  afterEach(() => {
    Object.assign(appConfig, originalConfig);
    defaultSiloClient.clearCache();
    mock.restore();
  });

  test('formatTomlKey quotes profile keys with colons and leaves bare keys unquoted', () => {
    expect(formatTomlKey('daniel')).toBe('daniel');
    expect(formatTomlKey('user_1-test')).toBe('user_1-test');
    expect(formatTomlKey('1:p-owner')).toBe('"1:p-owner"');
  });

  test('saveUserToken saves both bare keys and quoted Silo profile keys to TOML', async () => {
    const originalWrite = Bun.write;
    let writtenContent = '';
    Bun.write = mock((_path: any, data: any) => {
      writtenContent = String(data);
      return Promise.resolve(writtenContent.length);
    }) as any;

    try {
      await saveUserToken('testuser', 'new-token-456');
      expect(appConfig.simkl.users.testuser).toBe('new-token-456');
      expect(writtenContent).toContain('testuser = "new-token-456"');

      await saveUserToken('1:p-owner', {
        token: 'access-abc',
        refresh_token: 'refresh-xyz',
        expires_at: 1728000000000,
      });
      expect(appConfig.simkl.users['1:p-owner']).toEqual({
        token: 'access-abc',
        refresh_token: 'refresh-xyz',
        expires_at: 1728000000000,
      });
      expect(writtenContent).toContain(
        '"1:p-owner" = { token = "access-abc", refresh_token = "refresh-xyz", expires_at = 1728000000000 }',
      );
    } finally {
      Bun.write = originalWrite;
    }
  });

  test('saveAniListUserToken saves quoted Silo profile keys to TOML', async () => {
    const originalWrite = Bun.write;
    let writtenContent = '';
    Bun.write = mock((_path: any, data: any) => {
      writtenContent = String(data);
      return Promise.resolve(writtenContent.length);
    }) as any;

    try {
      await saveAniListUserToken('7:p-kids', {
        token: 'anilist-access-xyz',
        expires_at: 1759555000000,
      });
      expect(appConfig.anilist?.users?.['7:p-kids']).toEqual({
        token: 'anilist-access-xyz',
        expires_at: 1759555000000,
      });
      expect(writtenContent).toContain(
        '"7:p-kids" = { token = "anilist-access-xyz", expires_at = 1759555000000 }',
      );
    } finally {
      Bun.write = originalWrite;
    }
  });

  test('defaultSiloClient.getProfiles returns discovered Silo profiles', async () => {
    const fetchMock = mock((urlInput: string | URL) => {
      const url = urlInput.toString();
      if (url.includes('/api/v2/admin/users/1/profiles')) {
        return Promise.resolve(
          new Response(JSON.stringify({ items: [{ id: 'p-1', name: 'Alice', is_primary: true }] })),
        );
      }
      if (url.includes('/api/v2/admin/users')) {
        return Promise.resolve(
          new Response(JSON.stringify({ items: [{ id: '1', username: 'alice', enabled: true }] })),
        );
      }
      return Promise.resolve(new Response('{}', { status: 404 }));
    });
    global.fetch = fetchMock as any;

    const profiles = await defaultSiloClient.getProfiles({ forceRefresh: true });
    expect(profiles).toEqual([
      {
        key: '1:p-1',
        userId: '1',
        username: 'alice',
        profileId: 'p-1',
        profileName: 'Alice',
        displayName: 'alice',
        isPrimary: true,
      },
    ]);
  });
});
