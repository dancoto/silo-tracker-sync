import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { appConfig } from '../shared/config';
import { SiloClient } from './client';

describe('SiloClient', () => {
  let originalConfig: any;
  let originalFetch: typeof globalThis.fetch;
  let client: SiloClient;

  beforeEach(() => {
    originalConfig = JSON.parse(JSON.stringify(appConfig));
    originalFetch = globalThis.fetch;
    client = new SiloClient();
    appConfig.silo = {
      url: 'http://silo-mock:8080',
      api_key: 'sa_test_key',
      anime_libraries: ['Anime'],
      private_anime_libraries: ['Other Anime'],
      excluded_libraries: ['Home Videos'],
    };
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    Object.assign(appConfig, originalConfig);
    client.clearCache();
  });

  test('getProfiles fetches users and household profiles with canonical keys', async () => {
    globalThis.fetch = mock((urlInput: string | URL, init?: RequestInit) => {
      const url = urlInput.toString();
      const auth = (init?.headers as Headers)?.get('Authorization');
      expect(auth).toBe('Bearer sa_test_key');

      if (url.includes('/api/v2/admin/users/1/profiles')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              items: [
                { id: 'p-owner', name: 'Daniel', is_primary: true },
                { id: 'p-kids', name: 'Kids', is_primary: false },
              ],
            }),
          ),
        );
      }
      if (url.includes('/api/v2/admin/users/2/profiles')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              items: [{ id: 'p-owner', name: 'Alice', is_primary: true }],
            }),
          ),
        );
      }
      if (url.includes('/api/v2/admin/users')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              items: [
                { id: '1', username: 'daniel', enabled: true },
                { id: '2', username: 'alice', enabled: true },
                { id: '3', username: 'disabled_user', enabled: false },
              ],
            }),
          ),
        );
      }
      return Promise.resolve(new Response('{}', { status: 404 }));
    }) as any;

    const profiles = await client.getProfiles();
    expect(profiles).toHaveLength(3);
    expect(profiles[0]).toMatchObject({
      key: '2:p-owner',
      username: 'alice',
      displayName: 'alice',
    });
    expect(profiles[1]).toMatchObject({
      key: '1:p-owner',
      username: 'daniel',
      displayName: 'daniel',
    });
    expect(profiles[2]).toMatchObject({
      key: '1:p-kids',
      username: 'daniel',
      displayName: 'daniel (Kids)',
    });
  });

  test('listLibraryItems follows cursor pagination until has_more is false', async () => {
    let callCount = 0;
    globalThis.fetch = mock((urlInput: string | URL) => {
      callCount++;
      const url = urlInput.toString();
      if (!url.includes('cursor=')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              items: [{ content_id: 'series-1', type: 'series', title: 'Show 1', library_ids: ['1'] }],
              page: { next_cursor: 'cur-2', has_more: true },
            }),
          ),
        );
      }
      return Promise.resolve(
        new Response(
          JSON.stringify({
            items: [{ content_id: 'series-2', type: 'series', title: 'Show 2', library_ids: ['1'] }],
            page: { next_cursor: '', has_more: false },
          }),
        ),
      );
    }) as any;

    const items = await client.listLibraryItems('1', 'series');
    expect(callCount).toBe(2);
    expect(items.map((i) => i.content_id)).toEqual(['series-1', 'series-2']);
  });

  test('pickBestLibraryName prioritizes private anime libraries over standard anime libraries', async () => {
    globalThis.fetch = mock(() =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            items: [
              { id: '1', name: 'Anime', type: 'series', enabled: true },
              { id: '2', name: 'Other Anime', type: 'series', enabled: true },
            ],
          }),
        ),
      ),
    ) as any;

    const picked = await client.pickBestLibraryName(['1', '2']);
    expect(picked).toBe('Other Anime');
  });

  test('listLibraryItems automatically retries on HTTP 429 honoring Retry-After', async () => {
    const sleptMs: number[] = [];
    const rateLimitedClient = new SiloClient({
      sleep: async (ms) => {
        sleptMs.push(ms);
      },
      maxRateLimitRetries: 3,
    });

    let itemCalls = 0;
    globalThis.fetch = mock((urlInput: string | URL) => {
      if (urlInput.toString().includes('/api/v2/admin/catalog/capabilities')) {
        return Promise.resolve(new Response(JSON.stringify({ item_file_paths: true })));
      }
      itemCalls++;
      if (itemCalls === 1) {
        return Promise.resolve(
          new Response(JSON.stringify({ detail: 'rate limited' }), {
            status: 429,
            headers: { 'Retry-After': '2' },
          }),
        );
      }
      return Promise.resolve(
        new Response(
          JSON.stringify({
            items: [{ content_id: 'ep-1', type: 'episode', title: 'Ep 1', library_ids: ['3'] }],
            page: { has_more: false },
          }),
        ),
      );
    }) as any;

    const items = await rateLimitedClient.listLibraryItems('3', 'episode');
    expect(itemCalls).toBe(2);
    expect(items).toHaveLength(1);
    expect(sleptMs.length).toBeGreaterThanOrEqual(1);
    expect(sleptMs[0]).toBeGreaterThanOrEqual(2000);
  });

  test('proactively pauses before next page when X-RateLimit-Remaining reaches 0', async () => {
    const sleptMs: number[] = [];
    const pacedClient = new SiloClient({
      sleep: async (ms) => {
        sleptMs.push(ms);
      },
    });

    let itemCalls = 0;
    globalThis.fetch = mock((urlInput: string | URL) => {
      if (urlInput.toString().includes('/api/v2/admin/catalog/capabilities')) {
        return Promise.resolve(new Response(JSON.stringify({ item_file_paths: true })));
      }
      itemCalls++;
      if (itemCalls === 1) {
        const resetSec = Math.floor(Date.now() / 1000) + 3;
        return Promise.resolve(
          new Response(
            JSON.stringify({
              items: [{ content_id: 'ep-1', type: 'episode', title: 'Ep 1', library_ids: ['3'] }],
              page: { next_cursor: 'page-2', has_more: true },
            }),
            {
              status: 200,
              headers: {
                'X-RateLimit-Remaining': '0',
                'X-RateLimit-Reset': String(resetSec),
              },
            },
          ),
        );
      }
      return Promise.resolve(
        new Response(
          JSON.stringify({
            items: [{ content_id: 'ep-2', type: 'episode', title: 'Ep 2', library_ids: ['3'] }],
            page: { has_more: false },
          }),
        ),
      );
    }) as any;

    const items = await pacedClient.listLibraryItems('3', 'episode');
    expect(itemCalls).toBe(2);
    expect(items).toHaveLength(2);
    expect(sleptMs.length).toBe(1);
    expect(sleptMs[0]).toBeGreaterThan(0);
  });

  test('passes include_file_paths=true when capabilities reports item_file_paths=true', async () => {
    const requestedUrls: string[] = [];
    globalThis.fetch = mock((urlInput: string | URL) => {
      const url = urlInput.toString();
      requestedUrls.push(url);
      if (url.includes('/api/v2/admin/catalog/capabilities')) {
        return Promise.resolve(new Response(JSON.stringify({ item_file_paths: true })));
      }
      return Promise.resolve(
        new Response(
          JSON.stringify({
            items: [
              {
                content_id: 'ep-1',
                type: 'episode',
                title: 'Ep 1',
                library_ids: ['3'],
                versions: [{ file_id: 'f1', library_id: '3', file_path: '/anime/Show/S01E01.mkv' }],
              },
            ],
            page: { has_more: false },
          }),
        ),
      );
    }) as any;

    const items = await client.listLibraryItems('3', 'episode');
    expect(items[0]?.versions?.[0]?.file_path).toBe('/anime/Show/S01E01.mkv');
    expect(requestedUrls.some((u) => u.includes('include_file_paths=true'))).toBe(true);
  });

  test('falls back cleanly without include_file_paths if Silo answers 403', async () => {
    const requestedUrls: string[] = [];
    globalThis.fetch = mock((urlInput: string | URL) => {
      const url = urlInput.toString();
      requestedUrls.push(url);
      if (url.includes('/api/v2/admin/catalog/capabilities')) {
        return Promise.resolve(new Response(JSON.stringify({ item_file_paths: true })));
      }
      if (url.includes('include_file_paths=true')) {
        return Promise.resolve(new Response('forbidden', { status: 403 }));
      }
      return Promise.resolve(
        new Response(
          JSON.stringify({
            items: [{ content_id: 'ep-1', type: 'episode', title: 'Ep 1', library_ids: ['3'], versions: [] }],
            page: { has_more: false },
          }),
        ),
      );
    }) as any;

    const items = await client.listLibraryItems('3', 'episode');
    expect(items).toHaveLength(1);
    expect(requestedUrls.filter((u) => u.includes('/api/v2/admin/catalog/items')).length).toBe(2);
  });

  test('getSeriesEpisodesTargeted fetches single-series seasons and enriches episodes without full library scan', async () => {
    const requestedUrls: string[] = [];
    globalThis.fetch = mock((urlInput: string | URL, init?: RequestInit) => {
      const url = urlInput.toString();
      requestedUrls.push(url);
      const profileHeader = (init?.headers as Headers)?.get('X-Profile-Id');

      if (url.includes('/api/v2/profiles')) {
        return Promise.resolve(
          new Response(JSON.stringify({ items: [{ id: 'p-owner', name: 'Daniel', is_primary: true }] })),
        );
      }
      if (url.includes('/api/v2/catalog/series/series-1/seasons/1/episodes')) {
        expect(profileHeader).toBe('p-owner');
        return Promise.resolve(
          new Response(
            JSON.stringify({
              items: [{ content_id: 'ep-1', season_number: 1, episode_number: 1, title: 'Ep 1' }],
            }),
          ),
        );
      }
      if (url.includes('/api/v2/catalog/series/series-1/seasons')) {
        expect(profileHeader).toBe('p-owner');
        return Promise.resolve(
          new Response(
            JSON.stringify({
              items: [{ season_number: 1, title: 'Season 1: Arc A' }],
            }),
          ),
        );
      }
      if (url.includes('/api/v2/admin/catalog/capabilities')) {
        return Promise.resolve(new Response(JSON.stringify({ item_file_paths: true })));
      }
      if (url.includes('/api/v2/admin/catalog/items') && url.includes('content_ids=ep-1')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              items: [
                {
                  content_id: 'ep-1',
                  type: 'episode',
                  title: 'Ep 1',
                  series_id: 'series-1',
                  season_number: 1,
                  episode_number: 1,
                  library_ids: ['1'],
                  versions: [{ file_id: 'f1', library_id: '1', file_path: '/anime/ep1.mkv' }],
                },
              ],
            }),
          ),
        );
      }
      return Promise.resolve(new Response('{}', { status: 404 }));
    }) as any;

    const result = await client.getSeriesEpisodesTargeted('series-1', '1');
    expect(result).not.toBeNull();
    expect(result!.episodes).toHaveLength(1);
    expect(result!.episodes[0]?.versions?.[0]?.file_path).toBe('/anime/ep1.mkv');
    expect(result!.seasonNames.get(1)).toBe('Season 1: Arc A');
    expect(requestedUrls.some((u) => u.includes('type=episode'))).toBe(false);
  });

  test('listLibraryItems passes added_after query param when provided', async () => {
    const requestedUrls: string[] = [];
    globalThis.fetch = mock((urlInput: string | URL) => {
      const url = urlInput.toString();
      requestedUrls.push(url);
      if (url.includes('/api/v2/admin/catalog/capabilities')) {
        return Promise.resolve(new Response(JSON.stringify({ item_file_paths: false })));
      }
      return Promise.resolve(
        new Response(
          JSON.stringify({
            items: [{ content_id: 'ep-new', type: 'episode', series_id: 'series-1', title: 'New Ep', library_ids: ['3'] }],
            page: { has_more: false },
          }),
        ),
      );
    }) as any;

    const since = '2026-12-21T18:00:00.000Z';
    const items = await client.listLibraryItems('3', 'episode', { addedAfter: since });
    expect(items).toHaveLength(1);
    const itemsUrl = requestedUrls.find((u) => u.includes('/api/v2/admin/catalog/items'));
    expect(itemsUrl).toBeDefined();
    expect(new URL(itemsUrl!).searchParams.get('added_after')).toBe(since);
  });

  test('getSeriesEpisodesTargeted expands spanned_episodes for multi-episode files', async () => {
    globalThis.fetch = mock((urlInput: string | URL) => {
      const url = urlInput.toString();
      if (url.includes('/api/v2/profiles')) {
        return Promise.resolve(
          new Response(JSON.stringify({ items: [{ id: 'p-owner', name: 'Daniel', is_primary: true }] })),
        );
      }
      if (url.includes('/api/v2/catalog/series/series-multi/seasons/1/episodes')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              items: [
                {
                  content_id: 'ep-1',
                  season_number: 1,
                  episode_number: 1,
                  title: 'Episode 1',
                  spanned_episodes: [
                    { content_id: 'ep-2', episode_number: 2, title: 'Episode 2' },
                  ],
                },
              ],
            }),
          ),
        );
      }
      if (url.includes('/api/v2/catalog/series/series-multi/seasons')) {
        return Promise.resolve(
          new Response(JSON.stringify({ items: [{ season_number: 1, title: 'Season 1' }] })),
        );
      }
      if (url.includes('/api/v2/admin/catalog/capabilities')) {
        return Promise.resolve(new Response(JSON.stringify({ item_file_paths: true })));
      }
      if (url.includes('/api/v2/admin/catalog/items') && url.includes('content_ids=ep-1')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              items: [
                {
                  content_id: 'ep-1',
                  type: 'episode',
                  title: 'Episode 1',
                  series_id: 'series-multi',
                  season_number: 1,
                  episode_number: 1,
                  library_ids: ['1'],
                  versions: [{ file_id: 'f1', library_id: '1', file_path: '/anime/s01e01-e02.mkv' }],
                },
                {
                  content_id: 'ep-2',
                  type: 'episode',
                  title: 'Episode 2',
                  series_id: 'series-multi',
                  season_number: 1,
                  episode_number: 2,
                  library_ids: ['1'],
                  versions: [{ file_id: 'f1', library_id: '1', file_path: '/anime/s01e01-e02.mkv' }],
                },
              ],
            }),
          ),
        );
      }
      return Promise.resolve(new Response('{}', { status: 404 }));
    }) as any;

    const result = await client.getSeriesEpisodesTargeted('series-multi', '1');
    expect(result).not.toBeNull();
    expect(result!.episodes.map((e) => e.episode_number)).toEqual([1, 2]);
    expect(result!.episodes[1]?.versions?.[0]?.file_path).toBe('/anime/s01e01-e02.mkv');
  });

  test('recovers file paths and targeted sync after transient 500 errors on startup', async () => {
    let capCalls = 0;
    let profCalls = 0;

    globalThis.fetch = mock((urlInput: string | URL) => {
      const url = urlInput.toString();
      if (url.includes('/api/v2/admin/catalog/capabilities')) {
        capCalls++;
        if (capCalls === 1) {
          return Promise.resolve(new Response('Server restarting', { status: 503 }));
        }
        return Promise.resolve(new Response(JSON.stringify({ item_file_paths: true })));
      }
      if (url.includes('/api/v2/profiles')) {
        profCalls++;
        if (profCalls === 1) {
          return Promise.resolve(new Response('Server restarting', { status: 503 }));
        }
        return Promise.resolve(
          new Response(JSON.stringify({ items: [{ id: 'p-owner', name: 'Daniel', is_primary: true }] })),
        );
      }
      if (url.includes('/api/v2/catalog/series/series-1/seasons')) {
        return Promise.resolve(new Response(JSON.stringify({ items: [] })));
      }
      return Promise.resolve(
        new Response(JSON.stringify({ items: [], page: { has_more: false } })),
      );
    }) as any;

    // First attempts fail transiently (503) -> must NOT cache failure permanently
    await client.listLibraryItems('1', 'episode');
    expect(await client.getSeriesEpisodesTargeted('series-1', '1')).toBeNull();

    // Second attempts recover cleanly once Silo is back
    const requestedUrls: string[] = [];
    const baseFetch = globalThis.fetch;
    globalThis.fetch = mock((urlInput: string | URL, init?: RequestInit) => {
      requestedUrls.push(urlInput.toString());
      return (baseFetch as any)(urlInput, init);
    }) as any;

    await client.listLibraryItems('1', 'episode');
    expect(requestedUrls.some((u) => u.includes('include_file_paths=true'))).toBe(true);
    const targeted = await client.getSeriesEpisodesTargeted('series-1', '1');
    expect(targeted).not.toBeNull();
  });

  test('itemCache expires entries after TTL and listLibraryItems does not pollute itemCache', async () => {
    const shortTtlClient = new SiloClient({
      sleep: async () => {},
      itemCacheTtlMs: 25,
    });

    let itemFetchCount = 0;
    globalThis.fetch = mock((urlInput: string | URL) => {
      const url = urlInput.toString();
      if (url.includes('/api/v2/admin/catalog/capabilities')) {
        return Promise.resolve(new Response(JSON.stringify({ item_file_paths: false })));
      }
      if (url.includes('content_ids=series-ttl')) {
        itemFetchCount++;
        return Promise.resolve(
          new Response(
            JSON.stringify({
              items: [
                {
                  content_id: 'series-ttl',
                  type: 'series',
                  title: 'TTL Show',
                  tvdb_id: itemFetchCount === 1 ? '111' : '222',
                  library_ids: ['1'],
                },
              ],
            }),
          ),
        );
      }
      return Promise.resolve(
        new Response(
          JSON.stringify({
            items: [
              { content_id: 'series-ttl', type: 'series', title: 'TTL Show', tvdb_id: '111', library_ids: ['1'] },
            ],
            page: { has_more: false },
          }),
        ),
      );
    }) as any;

    // Bulk listLibraryItems should NOT populate itemCache
    await shortTtlClient.listLibraryItems('1', 'series');
    const first = await shortTtlClient.getCatalogItem('series-ttl');
    expect(itemFetchCount).toBe(1);
    expect(first?.tvdb_id).toBe('111');

    // Immediate second read hits cache
    const cached = await shortTtlClient.getCatalogItem('series-ttl');
    expect(itemFetchCount).toBe(1);
    expect(cached?.tvdb_id).toBe('111');

    // After TTL expires, refreshes from Silo
    await new Promise((r) => setTimeout(r, 40));
    const refreshed = await shortTtlClient.getCatalogItem('series-ttl');
    expect(itemFetchCount).toBe(2);
    expect(refreshed?.tvdb_id).toBe('222');
  });
});
