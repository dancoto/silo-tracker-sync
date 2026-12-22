import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import {
  getCatalogFilePath,
  loadCatalog,
  pruneSparseOverrides,
  saveCatalog,
  syncSiloCatalog,
  syncSiloSeries,
  type CatalogData,
} from './catalog';
import { defaultSiloClient } from '../silo';
import { appConfig } from '../shared/config';

describe('Silo Anime Catalog & Sparse Overrides Pruner', () => {
  let tempCatalogPath: string;
  let originalConfig: any;
  let originalFetch: typeof globalThis.fetch;
  let fetchMock: any;

  beforeEach(() => {
    tempCatalogPath = `/tmp/test-catalog-${Date.now()}-${Math.random().toString(36).slice(2)}.json`;
    originalConfig = JSON.parse(JSON.stringify(appConfig));
    originalFetch = globalThis.fetch;
    defaultSiloClient.clearCache();
    appConfig.silo = {
      url: 'http://silo-mock:8080',
      api_key: 'sa_mock_key',
      anime_libraries: ['Anime'],
      private_anime_libraries: ['Other Anime', 'Other Anime Movies'],
    };

    fetchMock = mock((urlInput: string | URL) => {
      const url = urlInput.toString();

      if (url.includes('/api/v2/libraries')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              items: [
                { id: '1', name: 'Anime', type: 'series', enabled: true },
                { id: '2', name: 'Movies', type: 'movies', enabled: true },
                { id: '3', name: 'Other Anime', type: 'series', enabled: true },
                { id: '4', name: 'Other Anime Movies', type: 'movies', enabled: true },
              ],
            }),
          ),
        );
      }

      if (url.includes('/api/v2/admin/catalog/items') && url.includes('content_ids=silo-series-1')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              items: [
                {
                  content_id: 'silo-series-1',
                  type: 'series',
                  title: 'Princess Lover!',
                  tvdb_id: '82310',
                  tmdb_id: '33333',
                  library_ids: ['3'],
                  versions: [],
                },
              ],
            }),
          ),
        );
      }

      if (url.includes('/api/v2/admin/catalog/items') && url.includes('type=series')) {
        if (url.includes('library_id=1')) {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                items: [
                  {
                    content_id: 'silo-series-2',
                    type: 'series',
                    title: 'Brand New Anime',
                    tvdb_id: '999111',
                    tmdb_id: '44444',
                    library_ids: ['1'],
                    versions: [],
                  },
                ],
                page: { has_more: false },
              }),
            ),
          );
        }
        if (url.includes('library_id=3')) {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                items: [
                  {
                    content_id: 'silo-series-1',
                    type: 'series',
                    title: 'Princess Lover!',
                    tvdb_id: '82310',
                    tmdb_id: '33333',
                    library_ids: ['3'],
                    versions: [],
                  },
                ],
                page: { has_more: false },
              }),
            ),
          );
        }
        return Promise.resolve(new Response(JSON.stringify({ items: [], page: { has_more: false } })));
      }

      if (url.includes('/api/v2/admin/catalog/items') && url.includes('type=episode')) {
        if (url.includes('library_id=1')) {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                items: [
                  {
                    content_id: 'silo-ep-3',
                    type: 'episode',
                    series_id: 'silo-series-2',
                    series_title: 'Brand New Anime',
                    season_number: 1,
                    episode_number: 1,
                    title: 'New Ep 1',
                    library_ids: ['1'],
                    versions: [{ file_id: 'f3', library_id: '1', file_path: '/anime/ep1.mkv' }],
                  },
                ],
                page: { has_more: false },
              }),
            ),
          );
        }
        if (url.includes('library_id=3')) {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                items: [
                  {
                    content_id: 'silo-ep-1',
                    type: 'episode',
                    series_id: 'silo-series-1',
                    series_title: 'Princess Lover!',
                    season_number: 0,
                    episode_number: 1,
                    title: 'OVA 1',
                    tvdb_id: '1001',
                    library_ids: ['3'],
                    versions: [{ file_id: 'f1', library_id: '3', file_path: '/anime/ova1.mkv' }],
                  },
                ],
                page: { has_more: false },
              }),
            ),
          );
        }
        return Promise.resolve(new Response(JSON.stringify({ items: [], page: { has_more: false } })));
      }

      if (url.includes('/api/v2/admin/catalog/items') && url.includes('type=movie')) {
        if (url.includes('library_id=4')) {
          return Promise.resolve(
            new Response(
              JSON.stringify({
                items: [
                  {
                    content_id: 'silo-movie-1',
                    type: 'movie',
                    title: 'Anime Movie',
                    tvdb_id: '555666',
                    library_ids: ['4'],
                    versions: [{ file_id: 'fm1', library_id: '4' }],
                  },
                ],
                page: { has_more: false },
              }),
            ),
          );
        }
        return Promise.resolve(new Response(JSON.stringify({ items: [], page: { has_more: false } })));
      }

      return Promise.resolve(new Response(JSON.stringify({ items: [] })));
    });

    globalThis.fetch = fetchMock;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    appConfig.silo = originalConfig.silo;
    defaultSiloClient.clearCache();
    if (existsSync(tempCatalogPath)) {
      unlinkSync(tempCatalogPath);
    }
  });

  test('pruneSparseOverrides only keeps explicit numeric, null, or skipped overrides', () => {
    const rawOverrides: any = {
      '82310': {
        title: 'Princess Lover!',
        seasons: {
          '0': {
            episodes: {
              '1': { name: 'OVA 1', anilistId: 8231, anilistEpisode: 1 },
              '2': { name: 'OVA 2' },
            },
          },
          '1': {
            episodes: {
              '1': { name: 'Ep 1' },
            },
          },
        },
      },
      '70861': {
        title: 'Love Hina',
        seasons: {
          '1': {
            episodes: {
              '25': { name: 'Final Special', anilistId: null },
            },
          },
        },
      },
      '75003': {
        title: 'Maburaho',
        seasons: {
          '0': {
            episodes: {
              '1': { name: 'Special 1', skipAniList: true },
            },
          },
        },
      },
      '999999': {
        title: 'Unmodified Anime',
        seasons: {
          '1': {
            episodes: {
              '1': { name: 'Ep 1' },
            },
          },
        },
      },
    };

    const pruned = pruneSparseOverrides(rawOverrides);
    expect(pruned['82310']?.seasons?.['0']?.episodes?.['1']?.anilistId).toBe(8231);
    expect(pruned['82310']?.seasons?.['0']?.episodes?.['2']).toBeUndefined();
    expect(pruned['82310']?.seasons?.['1']).toBeUndefined();
    expect(pruned['70861']?.seasons?.['1']?.episodes?.['25']?.anilistId).toBeNull();
    expect(pruned['75003']?.seasons?.['0']?.episodes?.['1']?.skipAniList).toBe(true);
    expect(pruned['999999']).toBeUndefined();
  });

  test('loadCatalog and saveCatalog read and write catalog correctly', () => {
    const data: CatalogData = {
      lastUpdated: '2026-10-13T10:00:00.000Z',
      shows: {
        '82310': {
          tvdbId: '82310',
          title: 'Princess Lover!',
          seasons: {
            '0': {
              seasonNumber: 0,
              episodes: {
                '1': { episodeNumber: 1, name: 'OVA 1' },
              },
            },
          },
        },
      },
    };

    saveCatalog(data, tempCatalogPath);
    const loaded = loadCatalog(tempCatalogPath);

    expect(loaded.lastUpdated).toBe('2026-10-13T10:00:00.000Z');
    expect(loaded.shows['82310']?.title).toBe('Princess Lover!');
    expect(loaded.shows['82310']?.seasons?.['0']?.episodes?.['1']?.name).toBe('OVA 1');
  });

  test('syncSiloCatalog scans Silo anime libraries and marks private libraries', async () => {
    const summary = await syncSiloCatalog({
      customCatalogPath: tempCatalogPath,
    });

    expect(summary.librariesScanned).toEqual(['Anime', 'Other Anime', 'Other Anime Movies']);
    expect(summary.totalSeriesScanned).toBe(2);
    expect(summary.totalEpisodesScanned).toBe(2);
    expect(summary.totalMoviesScanned).toBe(1);
    expect(summary.catalogShowsCount).toBe(3);
    expect(summary.catalogEpisodesCount).toBe(3);

    const loaded = loadCatalog(tempCatalogPath);
    expect(loaded.shows['82310']?.isPrivate).toBe(true);
    expect(loaded.shows['82310']?.libraryName).toBe('Other Anime');
    expect(loaded.shows['82310']?.seasons?.['0']?.episodes?.['1']?.name).toBe('OVA 1');
    expect(loaded.shows['999111']?.isPrivate).toBeUndefined();
    expect(loaded.shows['999111']?.libraryName).toBe('Anime');
    expect(loaded.shows['555666']?.isMovie).toBe(true);
    expect(loaded.shows['555666']?.isPrivate).toBe(true);
  });

  test('syncSiloSeries syncs a single series without scanning other shows', async () => {
    const summary = await syncSiloSeries('82310', {
      customCatalogPath: tempCatalogPath,
    });

    expect(summary.tvdbId).toBe('82310');
    expect(summary.title).toBe('Princess Lover!');
    expect(summary.deleted).toBe(false);
    expect(summary.totalEpisodes).toBe(1);

    const loaded = loadCatalog(tempCatalogPath);
    expect(loaded.shows['82310']).toBeDefined();
    expect(loaded.shows['999111']).toBeUndefined();
  });

  test('syncSiloSeries syncs a single movie from Silo', async () => {
    const summary = await syncSiloSeries('555666', {
      customCatalogPath: tempCatalogPath,
    });

    expect(summary.tvdbId).toBe('555666');
    expect(summary.title).toBe('Anime Movie');
    expect(summary.deleted).toBe(false);
    expect(summary.totalEpisodes).toBe(1);
  });

  test('syncSiloSeries marks deleted when series does not exist in Silo', async () => {
    const summary = await syncSiloSeries('9999999', {
      customCatalogPath: tempCatalogPath,
    });

    expect(summary.tvdbId).toBe('9999999');
    expect(summary.deleted).toBe(true);
    expect(summary.totalEpisodes).toBe(0);
  });

  test('syncSiloSeries syncs directly using siloSeriesId option', async () => {
    const summary = await syncSiloSeries('', {
      siloSeriesId: 'silo-series-1',
      customCatalogPath: tempCatalogPath,
    });

    expect(summary.tvdbId).toBe('82310');
    expect(summary.title).toBe('Princess Lover!');
    expect(summary.deleted).toBe(false);
    expect(summary.totalEpisodes).toBe(1);
  });

  test('syncSiloSeries auto-maps newly synced sequential episodes without touching specials', async () => {
    const tempOverridesPath = `/tmp/test-catalog-automap-${Date.now()}-${Math.random().toString(36).slice(2)}.json`;
    writeFileSync(
      tempOverridesPath,
      JSON.stringify(
        {
          '999222': {
            title: 'Weekly Airing Show',
            seasons: {
              '0': {
                episodes: {
                  '1': { name: 'Special 1', anilistId: 77700, anilistEpisode: 1 },
                },
              },
              '1': {
                episodes: {
                  '1': { name: 'Ep 1', anilistId: 77701 },
                  '2': { name: 'Ep 2', anilistId: 77701 },
                },
              },
            },
          },
        },
        null,
        2,
      ),
      'utf-8',
    );

    globalThis.fetch = mock((urlInput: string | URL) => {
      const url = urlInput.toString();
      if (url.includes('/api/v2/libraries')) {
        return Promise.resolve(
          new Response(JSON.stringify({ items: [{ id: '1', name: 'Anime', type: 'series', enabled: true }] })),
        );
      }
      if (url.includes('content_ids=silo-airing-1')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              items: [
                {
                  content_id: 'silo-airing-1',
                  type: 'series',
                  title: 'Weekly Airing Show',
                  tvdb_id: '999222',
                  library_ids: ['1'],
                },
              ],
            }),
          ),
        );
      }
      if (url.includes('type=episode')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              items: [
                { content_id: 'ep-s0e1', type: 'episode', series_id: 'silo-airing-1', season_number: 0, episode_number: 1, title: 'Special 1', library_ids: ['1'] },
                { content_id: 'ep-s0e2', type: 'episode', series_id: 'silo-airing-1', season_number: 0, episode_number: 2, title: 'Special 2', library_ids: ['1'] },
                { content_id: 'ep-s1e1', type: 'episode', series_id: 'silo-airing-1', season_number: 1, episode_number: 1, title: 'Ep 1', library_ids: ['1'] },
                { content_id: 'ep-s1e2', type: 'episode', series_id: 'silo-airing-1', season_number: 1, episode_number: 2, title: 'Ep 2', library_ids: ['1'] },
                { content_id: 'ep-s1e3', type: 'episode', series_id: 'silo-airing-1', season_number: 1, episode_number: 3, title: 'Ep 3', library_ids: ['1'] },
              ],
              page: { has_more: false },
            }),
          ),
        );
      }
      return Promise.resolve(new Response(JSON.stringify({ items: [] })));
    }) as any;

    try {
      const summary = await syncSiloSeries('999222', {
        siloSeriesId: 'silo-airing-1',
        customCatalogPath: tempCatalogPath,
        customOverridesPath: tempOverridesPath,
      });

      expect(summary.deleted).toBe(false);
      expect(summary.totalEpisodes).toBe(5);
      expect(summary.autoMappedOverridesCount).toBe(1);

      const saved = JSON.parse(readFileSync(tempOverridesPath, 'utf-8'));
      expect(saved['999222'].seasons['1'].episodes['3']).toEqual({
        name: 'Ep 3',
        anilistId: 77701,
        anilistEpisode: 3,
      });
      expect(saved['999222'].seasons['0'].episodes['2']).toBeUndefined();
    } finally {
      if (existsSync(tempOverridesPath)) {
        unlinkSync(tempOverridesPath);
      }
    }
  });

  test('syncSiloCatalog incremental mode syncs only series with newly added episodes via added_after', async () => {
    // Seed existing catalog with an untouched show + baseline lastUpdated
    saveCatalog(
      {
        lastUpdated: '2026-12-21T18:00:00.000Z',
        shows: {
          '111111': {
            tvdbId: '111111',
            title: 'Unchanged Show',
            siloSeriesId: 'silo-unchanged',
            libraryName: 'Anime',
            seasons: {
              '1': {
                seasonNumber: 1,
                episodes: { '1': { episodeNumber: 1, name: 'Ep 1', exists: true } },
              },
            },
          },
        },
      },
      tempCatalogPath,
    );

    const requestedUrls: string[] = [];
    globalThis.fetch = mock((urlInput: string | URL) => {
      const url = urlInput.toString();
      requestedUrls.push(url);
      if (url.includes('/api/v2/libraries')) {
        return Promise.resolve(
          new Response(JSON.stringify({ items: [{ id: '3', name: 'Anime', type: 'series', enabled: true }] })),
        );
      }
      if (url.includes('/api/v2/admin/catalog/capabilities')) {
        return Promise.resolve(new Response(JSON.stringify({ item_file_paths: false })));
      }
      if (url.includes('/api/v2/profiles')) {
        return Promise.resolve(
          new Response(JSON.stringify({ items: [{ id: 'p-owner', name: 'Daniel', is_primary: true }] })),
        );
      }
      if (url.includes('type=episode') && url.includes('added_after=')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              items: [
                {
                  content_id: 'ep-new-2',
                  type: 'episode',
                  title: 'New Episode 2',
                  series_id: 'silo-new-series',
                  season_number: 1,
                  episode_number: 2,
                  library_ids: ['3'],
                },
              ],
              page: { has_more: false },
            }),
          ),
        );
      }
      if (url.includes('content_ids=silo-new-series')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              items: [
                {
                  content_id: 'silo-new-series',
                  type: 'series',
                  title: 'Brand New Anime',
                  tvdb_id: '777888',
                  library_ids: ['3'],
                },
              ],
            }),
          ),
        );
      }
      if (url.includes('/api/v2/catalog/series/silo-new-series/seasons/1/episodes')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              items: [
                { content_id: 'ep-new-1', season_number: 1, episode_number: 1, title: 'Ep 1' },
                { content_id: 'ep-new-2', season_number: 1, episode_number: 2, title: 'New Episode 2' },
              ],
            }),
          ),
        );
      }
      if (url.includes('/api/v2/catalog/series/silo-new-series/seasons')) {
        return Promise.resolve(
          new Response(JSON.stringify({ items: [{ season_number: 1, title: 'Season 1' }] })),
        );
      }
      if (url.includes('content_ids=ep-new-1')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              items: [
                { content_id: 'ep-new-1', type: 'episode', series_id: 'silo-new-series', season_number: 1, episode_number: 1, title: 'Ep 1', library_ids: ['3'] },
                { content_id: 'ep-new-2', type: 'episode', series_id: 'silo-new-series', season_number: 1, episode_number: 2, title: 'New Episode 2', library_ids: ['3'] },
              ],
            }),
          ),
        );
      }
      return Promise.resolve(new Response(JSON.stringify({ items: [] })));
    }) as any;

    const summary = await syncSiloCatalog({
      libraryNames: ['Anime'],
      incremental: true,
      customCatalogPath: tempCatalogPath,
    });

    expect(summary.incremental).toBe(true);
    expect(summary.totalSeriesScanned).toBe(1);
    expect(summary.catalogShowsCount).toBe(2);
    // Must NEVER run a full type=series library listing
    expect(requestedUrls.some((u) => u.includes('type=series'))).toBe(false);

    const loaded = loadCatalog(tempCatalogPath);
    expect(loaded.shows['111111']?.title).toBe('Unchanged Show');
    expect(loaded.shows['777888']?.title).toBe('Brand New Anime');
    expect(loaded.shows['777888']?.seasons['1']?.episodes['2']?.name).toBe('New Episode 2');
  });

  test('getCatalogFilePath returns customPath or default location', () => {
    expect(getCatalogFilePath('/custom/path/catalog.json')).toBe('/custom/path/catalog.json');
    expect(getCatalogFilePath().endsWith('anime-catalog.json')).toBe(true);
  });
});
