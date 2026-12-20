import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { AnimeResolver } from '../anime/resolver';
import type { RawTvdbOverrides } from '../anime/tvdb-overrides';
import { autoMapSequentialOverrides } from './auto-map';
import type { CatalogData } from './catalog-types';

describe('Auto-Map Sequential Season Overrides Engine', () => {
  let tempOverridesPath: string;

  beforeEach(() => {
    const id = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    tempOverridesPath = `/tmp/test-automap-overrides-${id}.json`;
  });

  afterEach(() => {
    if (existsSync(tempOverridesPath)) {
      unlinkSync(tempOverridesPath);
    }
  });

  test('should automatically assign season AniList ID to sequential new episodes in numbered seasons and update resolver', () => {
    const initialOverrides: RawTvdbOverrides = {
      '457471': {
        title: 'Ongoing Seasonal Anime',
        seasons: {
          '1': {
            episodes: {
              '1': { name: 'Ep 1', anilistId: 185211 },
              '2': { name: 'Ep 2', anilistId: 185211 },
            },
          },
        },
      },
    };
    writeFileSync(tempOverridesPath, JSON.stringify(initialOverrides, null, 2), 'utf-8');

    const catalog: CatalogData = {
      lastUpdated: '2026-12-02T10:00:00.000Z',
      shows: {
        '457471': {
          tvdbId: '457471',
          title: 'Ongoing Seasonal Anime',
          seasons: {
            '1': {
              seasonNumber: 1,
              episodes: {
                '1': { episodeNumber: 1, name: 'Ep 1', exists: true },
                '2': { episodeNumber: 2, name: 'Ep 2', exists: true },
                '3': { episodeNumber: 3, name: 'Ep 3', exists: true },
                '4': { episodeNumber: 4, name: 'Ep 4', exists: true },
              },
            },
          },
        },
      },
    };

    const resolver = new AnimeResolver();
    resolver.setIndices(null, null, null, null);

    const summary = autoMapSequentialOverrides({
      customOverridesPath: tempOverridesPath,
      catalog,
      resolver,
    });

    expect(summary.mappedEpisodesCount).toBe(2);
    expect(summary.affectedShowsCount).toBe(1);
    expect(summary.affectedShowTitles).toEqual(['Ongoing Seasonal Anime']);
    expect(summary.details).toEqual([
      {
        tvdbId: '457471',
        title: 'Ongoing Seasonal Anime',
        season: 1,
        episode: 3,
        anilistId: 185211,
        anilistEpisode: 3,
        inheritedFromEpisode: 2,
      },
      {
        tvdbId: '457471',
        title: 'Ongoing Seasonal Anime',
        season: 1,
        episode: 4,
        anilistId: 185211,
        anilistEpisode: 4,
        inheritedFromEpisode: 3,
      },
    ]);

    const saved = JSON.parse(readFileSync(tempOverridesPath, 'utf-8')) as RawTvdbOverrides;
    expect(saved['457471']?.seasons?.['1']?.episodes?.['3']).toEqual({
      name: 'Ep 3',
      anilistId: 185211,
      anilistEpisode: 3,
    });
    expect(saved['457471']?.seasons?.['1']?.episodes?.['4']).toEqual({
      name: 'Ep 4',
      anilistId: 185211,
      anilistEpisode: 4,
    });

    // In-memory resolver should immediately resolve the newly auto-mapped episodes
    const resolvedEp3 = resolver.resolveEpisode({ tvdbId: '457471' }, 1, 3);
    expect(resolvedEp3?.anilist).toEqual({ mediaId: 185211, episodeNumber: 3 });
    const resolvedEp4 = resolver.resolveEpisode({ tvdbId: '457471' }, 1, 4);
    expect(resolvedEp4?.anilist).toEqual({ mediaId: 185211, episodeNumber: 4 });
  });

  test('should NOT auto-map specials (Season 0) or non-sequential episode gaps', () => {
    const initialOverrides: RawTvdbOverrides = {
      '82310': {
        title: 'Specials & Gaps Show',
        seasons: {
          '0': {
            episodes: {
              '1': { name: 'OVA 1', anilistId: 8231, anilistEpisode: 1 },
            },
          },
          '2': {
            episodes: {
              '1': { name: 'S2E1', anilistId: 99001, anilistEpisode: 1 },
            },
          },
        },
      },
    };
    writeFileSync(tempOverridesPath, JSON.stringify(initialOverrides, null, 2), 'utf-8');

    const catalog: CatalogData = {
      lastUpdated: '2026-12-02T10:00:00.000Z',
      shows: {
        '82310': {
          tvdbId: '82310',
          title: 'Specials & Gaps Show',
          seasons: {
            '0': {
              seasonNumber: 0,
              episodes: {
                '1': { episodeNumber: 1, name: 'OVA 1', exists: true },
                '2': { episodeNumber: 2, name: 'OVA 2', exists: true },
              },
            },
            '2': {
              seasonNumber: 2,
              episodes: {
                '1': { episodeNumber: 1, name: 'S2E1', exists: true },
                // Episode 2 is missing -> Episode 3 is NOT sequential!
                '3': { episodeNumber: 3, name: 'S2E3', exists: true },
              },
            },
          },
        },
      },
    };

    const summary = autoMapSequentialOverrides({
      customOverridesPath: tempOverridesPath,
      catalog,
      resolver: new AnimeResolver(),
    });

    expect(summary.mappedEpisodesCount).toBe(0);
    const saved = JSON.parse(readFileSync(tempOverridesPath, 'utf-8')) as RawTvdbOverrides;
    expect(saved['82310']?.seasons?.['0']?.episodes?.['2']).toBeUndefined();
    expect(saved['82310']?.seasons?.['2']?.episodes?.['3']).toBeUndefined();
  });

  test('should preserve split-cour anilistEpisode offsets when propagating sequentially', () => {
    const initialOverrides: RawTvdbOverrides = {
      '300001': {
        title: 'Split Cour Anime',
        seasons: {
          '1': {
            episodes: {
              '13': { name: 'Cour 2 Ep 1', anilistId: 200000, anilistEpisode: 1 },
            },
          },
        },
      },
    };
    writeFileSync(tempOverridesPath, JSON.stringify(initialOverrides, null, 2), 'utf-8');

    const catalog: CatalogData = {
      lastUpdated: '2026-12-02T10:00:00.000Z',
      shows: {
        '300001': {
          tvdbId: '300001',
          title: 'Split Cour Anime',
          seasons: {
            '1': {
              seasonNumber: 1,
              episodes: {
                '13': { episodeNumber: 13, name: 'Cour 2 Ep 1', exists: true },
                '14': { episodeNumber: 14, name: 'Cour 2 Ep 2', exists: true },
                '15': { episodeNumber: 15, name: 'Cour 2 Ep 3', exists: true },
              },
            },
          },
        },
      },
    };

    const summary = autoMapSequentialOverrides({
      customOverridesPath: tempOverridesPath,
      catalog,
      resolver: new AnimeResolver(),
    });

    expect(summary.mappedEpisodesCount).toBe(2);
    const saved = JSON.parse(readFileSync(tempOverridesPath, 'utf-8')) as RawTvdbOverrides;
    expect(saved['300001']?.seasons?.['1']?.episodes?.['14']).toEqual({
      name: 'Cour 2 Ep 2',
      anilistId: 200000,
      anilistEpisode: 2,
    });
    expect(saved['300001']?.seasons?.['1']?.episodes?.['15']).toEqual({
      name: 'Cour 2 Ep 3',
      anilistId: 200000,
      anilistEpisode: 3,
    });
  });

  test('should ignore virtual (non-disk) episodes and never overwrite skipped/null/existing overrides', () => {
    const initialOverrides: RawTvdbOverrides = {
      '500001': {
        title: 'Guardrail Show',
        seasons: {
          '1': {
            episodes: {
              '1': { name: 'Ep 1', anilistId: '12345' },
              '2': { name: 'Recap Ep 2', skipAniList: true },
              '4': { name: 'Ep 4', anilistId: 12345, anilistEpisode: 4 },
              '5': { name: 'Explicit Unmapped Ep 5', anilistId: null },
              '7': { name: 'Ep 7', anilistId: 12345, anilistEpisode: 7 },
            },
          },
        },
      },
    };
    writeFileSync(tempOverridesPath, JSON.stringify(initialOverrides, null, 2), 'utf-8');

    const catalog: CatalogData = {
      lastUpdated: '2026-12-02T10:00:00.000Z',
      shows: {
        '500001': {
          tvdbId: '500001',
          title: 'Guardrail Show',
          seasons: {
            '1': {
              seasonNumber: 1,
              episodes: {
                '1': { episodeNumber: 1, name: 'Ep 1', exists: true },
                '2': { episodeNumber: 2, name: 'Recap Ep 2', exists: true },
                '3': { episodeNumber: 3, name: 'Ep 3 (after skip)', exists: true },
                '4': { episodeNumber: 4, name: 'Ep 4', exists: true },
                '5': { episodeNumber: 5, name: 'Explicit Unmapped Ep 5', exists: true },
                '6': { episodeNumber: 6, name: 'Ep 6 (after null)', exists: true },
                '7': { episodeNumber: 7, name: 'Ep 7', exists: true },
                '8': {
                  episodeNumber: 8,
                  name: 'Future Ep 8',
                  exists: false,
                  locationType: 'Virtual',
                },
              },
            },
          },
        },
      },
    };

    const summary = autoMapSequentialOverrides({
      customOverridesPath: tempOverridesPath,
      catalog,
      resolver: new AnimeResolver(),
    });

    expect(summary.mappedEpisodesCount).toBe(0);
    const saved = JSON.parse(readFileSync(tempOverridesPath, 'utf-8')) as RawTvdbOverrides;
    // Skipped Ep 2 untouched, Ep 3 not inherited across skip
    expect(saved['500001']?.seasons?.['1']?.episodes?.['2']?.skipAniList).toBe(true);
    expect(saved['500001']?.seasons?.['1']?.episodes?.['3']).toBeUndefined();
    // Explicit null Ep 5 untouched, Ep 6 not inherited across null
    expect(saved['500001']?.seasons?.['1']?.episodes?.['5']?.anilistId).toBeNull();
    expect(saved['500001']?.seasons?.['1']?.episodes?.['6']).toBeUndefined();
    // Virtual future Ep 8 not auto-mapped
    expect(saved['500001']?.seasons?.['1']?.episodes?.['8']).toBeUndefined();
  });

  test('should respect official mappings: keep overrides sparse when identical, avoid clobbering new official cour, and propagate diverging overrides', () => {
    const initialOverrides: RawTvdbOverrides = {
      '600001': {
        title: 'Official Match Show',
        seasons: {
          '1': {
            episodes: {
              '1': { name: 'Ep 1', anilistId: 11111, anilistEpisode: 1 },
            },
          },
        },
      },
      '600002': {
        title: 'Official Cour Transition Show',
        seasons: {
          '1': {
            episodes: {
              '12': { name: 'Cour 1 Finale', anilistId: 11111, anilistEpisode: 12 },
            },
          },
        },
      },
      '600003': {
        title: 'Diverging Override Show',
        seasons: {
          '1': {
            episodes: {
              '13': { name: 'Cour 2 Ep 1', anilistId: 22222, anilistEpisode: 1 },
            },
          },
        },
      },
    };
    writeFileSync(tempOverridesPath, JSON.stringify(initialOverrides, null, 2), 'utf-8');

    const catalog: CatalogData = {
      lastUpdated: '2026-12-02T10:00:00.000Z',
      shows: {
        '600001': {
          tvdbId: '600001',
          title: 'Official Match Show',
          seasons: {
            '1': {
              seasonNumber: 1,
              episodes: {
                '1': { episodeNumber: 1, name: 'Ep 1', exists: true },
                '2': { episodeNumber: 2, name: 'Ep 2', exists: true },
              },
            },
          },
        },
        '600002': {
          tvdbId: '600002',
          title: 'Official Cour Transition Show',
          seasons: {
            '1': {
              seasonNumber: 1,
              episodes: {
                '12': { episodeNumber: 12, name: 'Cour 1 Finale', exists: true },
                '13': { episodeNumber: 13, name: 'Cour 2 Ep 1', exists: true },
              },
            },
          },
        },
        '600003': {
          tvdbId: '600003',
          title: 'Diverging Override Show',
          seasons: {
            '1': {
              seasonNumber: 1,
              episodes: {
                '13': { episodeNumber: 13, name: 'Cour 2 Ep 1', exists: true },
                '14': { episodeNumber: 14, name: 'Cour 2 Ep 2', exists: true },
              },
            },
          },
        },
      },
    };

    const mockResolver: any = {
      isInitialized: () => true,
      setTvdbOverrides: () => {},
      resolveOfficialEpisode: (series: any, _season: number, ep: number) => {
        if (series.tvdbId === '600001') {
          return { anilist: { mediaId: 11111, episodeNumber: ep }, source: 'anibridge' };
        }
        if (series.tvdbId === '600002') {
          if (ep <= 12) {
            return { anilist: { mediaId: 11111, episodeNumber: ep }, source: 'anibridge' };
          }
          return { anilist: { mediaId: 22222, episodeNumber: ep - 12 }, source: 'anibridge' };
        }
        if (series.tvdbId === '600003') {
          // Upstream wrongly maps Cour 2 episodes to Cour 1 (11111)
          return { anilist: { mediaId: 11111, episodeNumber: ep }, source: 'anibridge' };
        }
        return null;
      },
    };

    const summary = autoMapSequentialOverrides({
      customOverridesPath: tempOverridesPath,
      catalog,
      resolver: mockResolver,
    });

    // Only 600003 Ep 14 should be auto-mapped!
    expect(summary.mappedEpisodesCount).toBe(1);
    expect(summary.details[0]).toMatchObject({
      tvdbId: '600003',
      season: 1,
      episode: 14,
      anilistId: 22222,
      anilistEpisode: 2,
    });

    const saved = JSON.parse(readFileSync(tempOverridesPath, 'utf-8')) as RawTvdbOverrides;
    // 600001 Ep 2 already matches official -> kept sparse
    expect(saved['600001']?.seasons?.['1']?.episodes?.['2']).toBeUndefined();
    // 600002 Ep 13 transitioned to official Cour 2 (22222) -> NOT clobbered with 11111
    expect(saved['600002']?.seasons?.['1']?.episodes?.['13']).toBeUndefined();
    // 600003 Ep 14 inherited user's diverging Cour 2 override
    expect(saved['600003']?.seasons?.['1']?.episodes?.['14']).toEqual({
      name: 'Cour 2 Ep 2',
      anilistId: 22222,
      anilistEpisode: 2,
    });
  });

  test('should respect season-level anilistId shorthand and range keys without duplicating entries', () => {
    const initialOverrides: RawTvdbOverrides = {
      '700001': {
        title: 'Shorthand & Range Show',
        seasons: {
          '1': {
            anilistId: 55555,
            episodes: {
              '1': { name: 'Ep 1', anilistId: 55555 },
            },
          },
          '2': {
            episodes: {
              '1-3': { name: 'Arc 1', anilistId: 66666 },
            },
          },
        },
      },
    };
    writeFileSync(tempOverridesPath, JSON.stringify(initialOverrides, null, 2), 'utf-8');

    const catalog: CatalogData = {
      lastUpdated: '2026-12-02T10:00:00.000Z',
      shows: {
        '700001': {
          tvdbId: '700001',
          title: 'Shorthand & Range Show',
          seasons: {
            '1': {
              seasonNumber: 1,
              episodes: {
                '1': { episodeNumber: 1, name: 'Ep 1', exists: true },
                '2': { episodeNumber: 2, name: 'Ep 2', exists: true },
              },
            },
            '2': {
              seasonNumber: 2,
              episodes: {
                '1': { episodeNumber: 1, name: 'Ep 1', exists: true },
                '2': { episodeNumber: 2, name: 'Ep 2', exists: true },
                '3': { episodeNumber: 3, name: 'Ep 3', exists: true },
                '4': { episodeNumber: 4, name: 'Ep 4', exists: true },
              },
            },
          },
        },
      },
    };

    const summary = autoMapSequentialOverrides({
      customOverridesPath: tempOverridesPath,
      catalog,
      resolver: new AnimeResolver(),
    });

    expect(summary.mappedEpisodesCount).toBe(0);
    const saved = JSON.parse(readFileSync(tempOverridesPath, 'utf-8')) as RawTvdbOverrides;
    expect(saved['700001']?.seasons?.['1']?.episodes?.['2']).toBeUndefined();
    expect(saved['700001']?.seasons?.['2']?.episodes?.['2']).toBeUndefined();
    expect(saved['700001']?.seasons?.['2']?.episodes?.['4']).toBeUndefined();
  });

  test('should support targetTvdbId filtering so single-series sync only touches that show', () => {
    const initialOverrides: RawTvdbOverrides = {
      '800001': {
        title: 'Target Show',
        seasons: {
          '1': {
            episodes: {
              '1': { name: 'Ep 1', anilistId: 80001 },
            },
          },
        },
      },
      '800002': {
        title: 'Other Show',
        seasons: {
          '1': {
            episodes: {
              '1': { name: 'Ep 1', anilistId: 80002 },
            },
          },
        },
      },
    };
    writeFileSync(tempOverridesPath, JSON.stringify(initialOverrides, null, 2), 'utf-8');

    const catalog: CatalogData = {
      lastUpdated: '2026-12-02T10:00:00.000Z',
      shows: {
        '800001': {
          tvdbId: '800001',
          title: 'Target Show',
          seasons: {
            '1': {
              seasonNumber: 1,
              episodes: {
                '1': { episodeNumber: 1, name: 'Ep 1', exists: true },
                '2': { episodeNumber: 2, name: 'Ep 2', exists: true },
              },
            },
          },
        },
        '800002': {
          tvdbId: '800002',
          title: 'Other Show',
          seasons: {
            '1': {
              seasonNumber: 1,
              episodes: {
                '1': { episodeNumber: 1, name: 'Ep 1', exists: true },
                '2': { episodeNumber: 2, name: 'Ep 2', exists: true },
              },
            },
          },
        },
      },
    };

    const summary = autoMapSequentialOverrides({
      customOverridesPath: tempOverridesPath,
      catalog,
      targetTvdbId: '800001',
      resolver: new AnimeResolver(),
    });

    expect(summary.mappedEpisodesCount).toBe(1);
    const saved = JSON.parse(readFileSync(tempOverridesPath, 'utf-8')) as RawTvdbOverrides;
    expect(saved['800001']?.seasons?.['1']?.episodes?.['2']?.anilistId).toBe(80001);
    expect(saved['800002']?.seasons?.['1']?.episodes?.['2']).toBeUndefined();
  });
});
