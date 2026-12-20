import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { importSiloAnimeMappings } from './importer';
import { defaultSiloClient } from '../silo';
import { appConfig } from '../shared/config';

describe('Silo Mappings Bulk Importer', () => {
  let tempOverridesPath: string;
  let originalConfig: any;
  let originalFetch: typeof globalThis.fetch;

  beforeEach(() => {
    tempOverridesPath = `/tmp/test-importer-${Date.now()}-${Math.random().toString(36).slice(2)}.json`;
    originalConfig = JSON.parse(JSON.stringify(appConfig));
    originalFetch = globalThis.fetch;
    defaultSiloClient.clearCache();
    appConfig.silo = { url: 'http://silo-mock:8080', api_key: 'sa_mock_key' };

    const initialOverrides = {
      '70861': {
        title: 'Love Hina',
        seasons: {
          '1': {
            episodes: {
              '25': {
                name: 'Final Special',
                anilistId: null,
              },
            },
          },
        },
      },
      '82310': {
        title: 'Princess Lover!',
        seasons: {
          '0': {
            episodes: {
              '1': {
                name: 'OVA 1',
                anilistId: 8231,
                anilistEpisode: 1,
              },
            },
          },
        },
      },
      '75003': {
        title: 'Maburaho',
        seasons: {
          '0': {
            episodes: {
              '1': {
                name: 'Special 1',
                skipAniList: true,
              },
            },
          },
        },
      },
    };

    writeFileSync(tempOverridesPath, JSON.stringify(initialOverrides, null, 2), 'utf-8');

    globalThis.fetch = mock((urlInput: string | URL) => {
      const url = urlInput.toString();

      if (url.includes('/api/v2/libraries')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              items: [
                { id: '1', name: 'Anime', type: 'series', enabled: true },
                { id: '2', name: 'Movies', type: 'movies', enabled: true },
              ],
            }),
          ),
        );
      }

      if (url.includes('/api/v2/admin/catalog/items') && url.includes('type=series')) {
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
                  library_ids: ['1'],
                },
                {
                  content_id: 'silo-series-2',
                  type: 'series',
                  title: 'Brand New Anime',
                  tvdb_id: '999111',
                  tmdb_id: '44444',
                  library_ids: ['1'],
                },
              ],
              page: { has_more: false },
            }),
          ),
        );
      }

      if (url.includes('/api/v2/admin/catalog/items') && url.includes('type=episode')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              items: [
                { content_id: 'ep-1', type: 'episode', series_id: 'silo-series-1', season_number: 0, episode_number: 1, title: 'OVA 1 Official Name', library_ids: ['1'] },
                { content_id: 'ep-2', type: 'episode', series_id: 'silo-series-1', season_number: 0, episode_number: 2, title: 'OVA 2', library_ids: ['1'] },
                { content_id: 'ep-3', type: 'episode', series_id: 'silo-series-2', season_number: 1, episode_number: 1, title: 'New Ep 1', library_ids: ['1'] },
                { content_id: 'ep-4', type: 'episode', series_id: 'silo-series-2', season_number: 1, episode_number: 2, title: 'New Ep 2', library_ids: ['1'] },
              ],
              page: { has_more: false },
            }),
          ),
        );
      }

      if (url.includes('/api/v2/admin/catalog/items') && url.includes('type=movie')) {
        return Promise.resolve(
          new Response(JSON.stringify({ items: [], page: { has_more: false } })),
        );
      }

      return Promise.resolve(new Response('{}'));
    }) as any;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    appConfig.silo = originalConfig.silo;
    defaultSiloClient.clearCache();
    if (existsSync(tempOverridesPath)) {
      unlinkSync(tempOverridesPath);
    }
  });

  test('bulk imports anime from Silo while strictly preserving manual mappings', async () => {
    const summary = await importSiloAnimeMappings({
      libraryNames: ['Anime'],
      customOverridesPath: tempOverridesPath,
    });

    expect(summary.totalSeriesScanned).toBe(2);
    expect(summary.totalEpisodesScanned).toBe(4);
    expect(summary.showsAdded).toBe(1);
    expect(summary.episodesAdded).toBe(3);
    expect(summary.preservedManualEpisodes).toBe(1);

    const updated = JSON.parse(readFileSync(tempOverridesPath, 'utf-8'));

    expect(updated['82310'].seasons['0'].episodes['1'].anilistId).toBe(8231);
    expect(updated['82310'].seasons['0'].episodes['1'].anilistEpisode).toBe(1);
    expect(updated['82310'].seasons['0'].episodes['2']?.name).toBe('OVA 2');
    expect(updated['70861'].seasons['1'].episodes['25'].anilistId).toBeNull();
    expect(updated['75003'].seasons['0'].episodes['1'].skipAniList).toBe(true);
    expect(updated['999111']?.title).toBe('Brand New Anime');

    expect(summary.backupPath).toBeDefined();
    expect(existsSync(summary.backupPath!)).toBe(true);
    unlinkSync(summary.backupPath!);
  });
});
