import { existsSync, unlinkSync } from 'node:fs';
import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { AniBridgeIndex, defaultAnimeResolver } from './anime';
import { TvdbOverridesIndex } from './anime/tvdb-overrides';
import { clearProcessedEvents, defaultSiloClient, type SiloAdminCatalogItem } from './silo';
import { clearNotificationCooldowns, handleWebhook } from './main';
import {
  clearSeriesSyncQueue,
  flushAllPendingSeriesSync,
  getPendingLibrarySyncCount,
  getPendingSeriesSyncCount,
  resetCatalogSyncRunner,
  resetSeriesSyncRunner,
  setCatalogSyncRunner,
  setSeriesSyncRunner,
} from './overrides/series-debouncer';
import { appConfig } from './shared/config';

describe('Silo Main Webhook Handler', () => {
  let fetchMock: any;
  let originalConfig: any;
  let tempOverridesPath: string;
  let catalogItems: Record<string, SiloAdminCatalogItem>;
  const originalFetch = global.fetch;

  beforeEach(() => {
    clearSeriesSyncQueue();
    clearProcessedEvents();
    clearNotificationCooldowns();
    tempOverridesPath = `/tmp/test-main-overrides-${Date.now()}-${Math.random().toString(36).slice(2)}.json`;
    defaultAnimeResolver.setTvdbOverridesPath(tempOverridesPath);
    originalConfig = JSON.parse(JSON.stringify(appConfig));

    appConfig.silo = {
      url: 'http://silo-mock:8080',
      api_key: 'sa_mock_key',
      anime_libraries: ['Anime', 'Anime Movies'],
      private_anime_libraries: ['Other Anime', 'Other Anime Movies'],
      excluded_libraries: ['Home Videos'],
    };
    appConfig.simkl = {
      app_name: 'silo-tracker-sync',
      client_id: 'mock-simkl-client-id',
      users: {
        '1:p-owner': 'mock-simkl-owner-token',
        '1:p-kids': 'mock-simkl-kids-token',
      },
    };
    appConfig.anilist = {
      client_id: 'mock-al-id',
      client_secret: 'mock-al-secret',
      users: {
        '1:p-owner': 'mock-al-owner-token',
        '1:p-kids': 'mock-al-kids-token',
      },
    };
    appConfig.apprise = {
      url: 'http://apprise-mock:8001/notify/apprise',
      tag: 'mapping',
    };

    const testAniBridge = AniBridgeIndex.parse({
      'anidb:9541:R': {
        'tvdb_show:267440:s1': { '1-25': '1-25' },
        'anilist:16498': { '1-25': '1-25' },
      },
      'anidb:12345:R': {
        'tmdb_movie:12345': { '1': '1' },
        'anilist:164': { '1': '1' },
      },
      'anidb:7777:R': {
        'tvdb_show:77777:s1': { '1-12': '1-12' },
      },
    });
    defaultAnimeResolver.setIndices(testAniBridge);
    defaultSiloClient.clearCache();

    catalogItems = {
      'series-aot': {
        content_id: 'series-aot',
        type: 'series',
        title: 'Attack on Titan',
        year: 2013,
        tvdb_id: '267440',
        tmdb_id: '1429',
        library_ids: ['1'],
      },
      'ep-aot-1': {
        content_id: 'ep-aot-1',
        type: 'episode',
        title: 'To You, in 2000 Years',
        series_id: 'series-aot',
        series_title: 'Attack on Titan',
        season_number: 1,
        episode_number: 1,
        library_ids: ['1'],
      },
      'ep-aot-s0e1': {
        content_id: 'ep-aot-s0e1',
        type: 'episode',
        title: 'Special 1',
        series_id: 'series-aot',
        series_title: 'Attack on Titan',
        season_number: 0,
        episode_number: 1,
        library_ids: ['1'],
      },
      'series-private': {
        content_id: 'series-private',
        type: 'series',
        title: 'Private Show',
        tvdb_id: '267440',
        library_ids: ['3'],
      },
      'ep-private-1': {
        content_id: 'ep-private-1',
        type: 'episode',
        title: 'Private Ep 1',
        series_id: 'series-private',
        series_title: 'Private Show',
        season_number: 1,
        episode_number: 1,
        library_ids: ['3'],
      },
      'series-unmapped': {
        content_id: 'series-unmapped',
        type: 'series',
        title: 'Unmapped Anime',
        tvdb_id: '77777',
        library_ids: ['1'],
      },
      'ep-unmapped-1': {
        content_id: 'ep-unmapped-1',
        type: 'episode',
        title: 'Mystery Ep',
        series_id: 'series-unmapped',
        series_title: 'Unmapped Anime',
        season_number: 1,
        episode_number: 1,
        library_ids: ['1'],
      },
      'movie-anime': {
        content_id: 'movie-anime',
        type: 'movie',
        title: 'Princess Mononoke',
        tmdb_id: '12345',
        library_ids: ['2'],
      },
      'series-bb': {
        content_id: 'series-bb',
        type: 'series',
        title: 'Breaking Bad',
        tvdb_id: '81189',
        tmdb_id: '1396',
        imdb_id: 'tt0903747',
        library_ids: ['4'],
      },
      'ep-bb-1': {
        content_id: 'ep-bb-1',
        type: 'episode',
        title: 'Pilot',
        series_id: 'series-bb',
        series_title: 'Breaking Bad',
        season_number: 1,
        episode_number: 1,
        library_ids: ['4'],
      },
      'movie-std': {
        content_id: 'movie-std',
        type: 'movie',
        title: 'Inception',
        tmdb_id: '27205',
        imdb_id: 'tt1375666',
        library_ids: ['5'],
      },
      'movie-excluded': {
        content_id: 'movie-excluded',
        type: 'movie',
        title: 'Birthday Video',
        library_ids: ['6'],
      },
    };

    fetchMock = mock((urlInput: string | URL, options?: any) => {
      const url = urlInput.toString();

      if (url.includes('/api/v2/libraries')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              items: [
                { id: '1', name: 'Anime', type: 'series', enabled: true },
                { id: '2', name: 'Anime Movies', type: 'movies', enabled: true },
                { id: '3', name: 'Other Anime', type: 'series', enabled: true },
                { id: '4', name: 'TV Shows', type: 'series', enabled: true },
                { id: '5', name: 'Movies', type: 'movies', enabled: true },
                { id: '6', name: 'Home Videos', type: 'movies', enabled: true },
              ],
            }),
          ),
        );
      }

      if (url.includes('/api/v2/admin/catalog/items')) {
        const parsed = new URL(url);
        const ids = parsed.searchParams.getAll('content_ids');
        const found = ids
          .map((id) => catalogItems[id])
          .filter((it): it is SiloAdminCatalogItem => Boolean(it));
        return Promise.resolve(new Response(JSON.stringify({ items: found })));
      }

      if (url.includes('api.simkl.com/sync/history')) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              added: { movies: 1, shows: 1, anime: 1, episodes: 1, statuses: [] },
              not_found: { movies: [], shows: [], anime: [], episodes: [] },
            }),
          ),
        );
      }

      if (url.includes('graphql.anilist.co')) {
        const body = JSON.parse(options?.body || '{}');
        if (String(body.query).includes('MediaList')) {
          return Promise.resolve(
            new Response(JSON.stringify({ data: { Media: { episodes: 25, mediaListEntry: null } } })),
          );
        }
        return Promise.resolve(
          new Response(JSON.stringify({ data: { SaveMediaListEntry: { id: 1, progress: 1, status: 'CURRENT' } } })),
        );
      }

      if (url.includes('apprise-mock')) {
        return Promise.resolve(new Response('OK', { status: 200 }));
      }

      return Promise.resolve(new Response('{}'));
    });

    global.fetch = fetchMock;
  });

  afterEach(() => {
    clearSeriesSyncQueue();
    resetSeriesSyncRunner();
    resetCatalogSyncRunner();
    Object.assign(appConfig, originalConfig);
    defaultAnimeResolver.setTvdbOverrides(null);
    defaultSiloClient.clearCache();
    if (existsSync(tempOverridesPath)) {
      unlinkSync(tempOverridesPath);
    }
    mock.restore();
  });

  afterAll(() => {
    global.fetch = originalFetch;
    defaultAnimeResolver.reset();
  });

  test('scrobbles completed anime episode to both Simkl and AniList for the matching Silo profile', async () => {
    await handleWebhook(
      {
        event_id: 'evt-anime-ep-1',
        event_name: 'session.stopped',
        payload: {
          history: {
            session_id: 's-1',
            user_id: '1',
            username: 'daniel',
            profile_id: 'p-kids',
            profile_name: 'Kids',
            media_item_id: 'ep-aot-1',
            media_title: 'To You, in 2000 Years',
            media_type: 'episode',
            series_title: 'Attack on Titan',
            season_number: 1,
            episode_number: 1,
            watched_seconds: 1300,
            duration_seconds: 1440,
            completed: true,
          },
        },
      },
      { debounceMs: 0 },
    );

    const simklCalls = fetchMock.mock.calls.filter((c: any[]) =>
      c[0].toString().includes('api.simkl.com/sync/history'),
    );
    expect(simklCalls.length).toBe(1);
    expect(simklCalls[0][1].headers.get('Authorization')).toBe('Bearer mock-simkl-kids-token');
    const simklBody = JSON.parse(simklCalls[0][1].body);
    expect(String(simklBody.anime[0].ids.anilist)).toBe('16498');
    expect(simklBody.anime[0].episodes[0].number).toBe(1);

    const alCalls = fetchMock.mock.calls.filter((c: any[]) =>
      c[0].toString().includes('graphql.anilist.co'),
    );
    expect(alCalls.length).toBeGreaterThanOrEqual(1);
    expect(alCalls[0][1].headers.Authorization).toBe('Bearer mock-al-kids-token');
  });

  test('skips Simkl and sends private=true to AniList for private anime libraries', async () => {
    await handleWebhook(
      {
        event_id: 'evt-private-1',
        event_name: 'session.stopped',
        payload: {
          history: {
            session_id: 's-priv',
            user_id: '1',
            username: 'daniel',
            profile_id: 'p-owner',
            media_item_id: 'ep-private-1',
            media_title: 'Private Ep 1',
            media_type: 'episode',
            series_title: 'Private Show',
            season_number: 1,
            episode_number: 1,
            watched_seconds: 1300,
            duration_seconds: 1440,
            completed: true,
          },
        },
      },
      { debounceMs: 0 },
    );

    const simklCalls = fetchMock.mock.calls.filter((c: any[]) =>
      c[0].toString().includes('api.simkl.com/sync/history'),
    );
    expect(simklCalls.length).toBe(0);

    const alSaveCall = fetchMock.mock.calls.find(
      (c: any[]) =>
        c[0].toString().includes('graphql.anilist.co') &&
        String(c[1]?.body).includes('SaveMediaListEntry'),
    );
    expect(alSaveCall).toBeDefined();
    const vars = JSON.parse(alSaveCall[1].body).variables;
    expect(vars.private).toBe(true);
    expect(vars.mediaId).toBe(16498);
  });

  test('scrobbles standard TV episodes and movies directly to Simkl via TVDB/TMDB/IMDb', async () => {
    await handleWebhook(
      {
        event_id: 'evt-std-ep',
        event_name: 'session.stopped',
        payload: {
          history: {
            session_id: 's-bb',
            user_id: '1',
            username: 'daniel',
            profile_id: 'p-owner',
            media_item_id: 'ep-bb-1',
            media_title: 'Pilot',
            media_type: 'episode',
            series_title: 'Breaking Bad',
            season_number: 1,
            episode_number: 1,
            watched_seconds: 3000,
            duration_seconds: 3400,
            completed: true,
          },
        },
      },
      { debounceMs: 0 },
    );

    await handleWebhook(
      {
        event_id: 'evt-std-movie',
        event_name: 'session.stopped',
        payload: {
          history: {
            session_id: 's-mov',
            user_id: '1',
            username: 'daniel',
            profile_id: 'p-owner',
            media_item_id: 'movie-std',
            media_title: 'Inception',
            media_type: 'movie',
            watched_seconds: 8000,
            duration_seconds: 8880,
            completed: true,
          },
        },
      },
      { debounceMs: 0 },
    );

    const simklCalls = fetchMock.mock.calls.filter((c: any[]) =>
      c[0].toString().includes('api.simkl.com/sync/history'),
    );
    expect(simklCalls.length).toBe(2);
    const epBody = JSON.parse(simklCalls[0][1].body);
    expect(epBody.shows[0].ids.tvdb).toBe('81189');
    const movieBody = JSON.parse(simklCalls[1][1].body);
    expect(movieBody.movies[0].ids.tmdb).toBe('27205');
  });

  test('ignores excluded libraries, incomplete plays, and duplicate event_ids', async () => {
    // Excluded library
    await handleWebhook(
      {
        event_id: 'evt-excl',
        event_name: 'session.stopped',
        payload: {
          history: {
            session_id: 's-ex',
            user_id: '1',
            username: 'daniel',
            profile_id: 'p-owner',
            media_item_id: 'movie-excluded',
            media_title: 'Birthday Video',
            media_type: 'movie',
            completed: true,
          },
        },
      },
      { debounceMs: 0 },
    );

    // Incomplete play (< 80% and completed=false)
    await handleWebhook(
      {
        event_id: 'evt-incomp',
        event_name: 'session.stopped',
        payload: {
          history: {
            session_id: 's-inc',
            user_id: '1',
            username: 'daniel',
            profile_id: 'p-owner',
            media_item_id: 'movie-std',
            media_title: 'Inception',
            media_type: 'movie',
            watched_seconds: 100,
            duration_seconds: 8880,
            completed: false,
          },
        },
      },
      { debounceMs: 0 },
    );

    // Duplicate event_id should only process once
    const dupEnvelope = {
      event_id: 'evt-dup-movie',
      event_name: 'session.stopped',
      payload: {
        history: {
          session_id: 's-dup',
          user_id: '1',
          username: 'daniel',
          profile_id: 'p-owner',
          media_item_id: 'movie-anime',
          media_title: 'Princess Mononoke',
          media_type: 'movie',
          completed: true,
        },
      },
    };
    await handleWebhook(dupEnvelope, { debounceMs: 0 });
    await handleWebhook(dupEnvelope, { debounceMs: 0 });

    const simklCalls = fetchMock.mock.calls.filter((c: any[]) =>
      c[0].toString().includes('api.simkl.com/sync/history'),
    );
    expect(simklCalls.length).toBe(1);
    const body = JSON.parse(simklCalls[0][1].body);
    expect(String(body.movies[0].ids.anilist)).toBe('164');
  });

  test('alerts Apprise on session.started when anime episode has missing AniList mapping', async () => {
    await handleWebhook(
      {
        event_id: 'evt-start-unmapped',
        event_name: 'session.started',
        payload: {
          session: {
            session_id: 's-start',
            user_id: '1',
            username: 'daniel',
            profile_id: 'p-owner',
            content_id: 'ep-unmapped-1',
            media_title: 'Unmapped Anime',
            media_type: 'series',
            series_name: 'Unmapped Anime',
            episode_name: 'Mystery Ep',
            season_number: 1,
            episode_number: 1,
          },
        },
      },
      { debounceMs: 0 },
    );

    const appriseCalls = fetchMock.mock.calls.filter((c: any[]) =>
      c[0].toString().includes('apprise-mock'),
    );
    expect(appriseCalls.length).toBe(1);

    // No scrobbles on PlaybackStart
    const simklCalls = fetchMock.mock.calls.filter((c: any[]) =>
      c[0].toString().includes('api.simkl.com/sync/history'),
    );
    expect(simklCalls.length).toBe(0);
  });

  test('respects manual TVDB overrides for anime specials (skip Simkl, scrobble AniList)', async () => {
    defaultAnimeResolver.setTvdbOverrides(
      TvdbOverridesIndex.parse({
        '267440': {
          title: 'Attack on Titan',
          seasons: {
            '0': {
              episodes: {
                '1': { name: 'Special 1', anilistId: 18397, anilistEpisode: 1 },
              },
            },
          },
        },
      }),
    );

    await handleWebhook(
      {
        event_id: 'evt-special-1',
        event_name: 'session.stopped',
        payload: {
          history: {
            session_id: 's-sp',
            user_id: '1',
            username: 'daniel',
            profile_id: 'p-owner',
            media_item_id: 'ep-aot-s0e1',
            media_title: 'Special 1',
            media_type: 'episode',
            series_title: 'Attack on Titan',
            season_number: 0,
            episode_number: 1,
            completed: true,
          },
        },
      },
      { debounceMs: 0 },
    );

    const simklCalls = fetchMock.mock.calls.filter((c: any[]) =>
      c[0].toString().includes('api.simkl.com/sync/history'),
    );
    expect(simklCalls.length).toBe(0);

    const alSaveCall = fetchMock.mock.calls.find(
      (c: any[]) =>
        c[0].toString().includes('graphql.anilist.co') &&
        String(c[1]?.body).includes('SaveMediaListEntry'),
    );
    expect(alSaveCall).toBeDefined();
    expect(JSON.parse(alSaveCall[1].body).variables.mediaId).toBe(18397);
  });

  test('queues debounced series sync on catalog.item.changed and ignores artwork-only changes', async () => {
    const syncSeriesMock = mock(async (tvdbId: string, _opts?: any) => ({
      tvdbId,
      title: 'Attack on Titan',
      deleted: false,
      totalEpisodes: 1,
      prunedOverridesCount: 0,
    }));
    setSeriesSyncRunner(syncSeriesMock);

    // Artwork-only change should be ignored
    await handleWebhook(
      {
        event_id: 'evt-artwork',
        event_name: 'catalog.item.changed',
        payload: { library_id: '1', content_id: 'series-aot', change: 'artwork' },
      },
      { debounceMs: 500 },
    );
    expect(getPendingSeriesSyncCount()).toBe(0);

    // Metadata/content change should enqueue
    await handleWebhook(
      {
        event_id: 'evt-meta',
        event_name: 'catalog.item.changed',
        payload: { library_id: '1', content_id: 'ep-aot-1', change: 'added' },
      },
      { debounceMs: 500 },
    );
    expect(getPendingSeriesSyncCount()).toBe(1);

    await flushAllPendingSeriesSync();
    expect(syncSeriesMock).toHaveBeenCalledTimes(1);
    expect(syncSeriesMock.mock.calls[0]![0]).toBe('267440');
    expect(syncSeriesMock.mock.calls[0]![1]?.siloSeriesId).toBe('series-aot');
  });

  test('queues debounced library sync on catalog.library.changed for anime libraries only', async () => {
    const syncCatalogMock = mock(async (opts?: any) => ({
      librariesScanned: opts?.libraryNames ?? [],
      totalSeriesScanned: 1,
      totalEpisodesScanned: 1,
      totalMoviesScanned: 0,
      catalogShowsCount: 1,
      catalogEpisodesCount: 1,
      lastUpdated: new Date().toISOString(),
    }));
    setCatalogSyncRunner(syncCatalogMock);

    // Non-anime library ignored
    await handleWebhook(
      {
        event_id: 'evt-lib-tv',
        event_name: 'catalog.library.changed',
        payload: { library_id: '4', reason: 'scan', new: 3, updated: 0, missing: 0 },
      },
      { debounceMs: 500 },
    );
    expect(getPendingLibrarySyncCount()).toBe(0);

    // Anime library with changes queued
    await handleWebhook(
      {
        event_id: 'evt-lib-anime',
        event_name: 'catalog.library.changed',
        payload: { library_id: '1', reason: 'scan', new: 2, updated: 0, missing: 0 },
      },
      { debounceMs: 500 },
    );
    expect(getPendingLibrarySyncCount()).toBe(1);

    await flushAllPendingSeriesSync();
    expect(syncCatalogMock).toHaveBeenCalledTimes(1);
    expect(syncCatalogMock.mock.calls[0]![0]?.libraryNames).toEqual(['Anime']);
    expect(syncCatalogMock.mock.calls[0]![0]?.incremental).toBe(true);

    // Deletions (missing > 0) should disable incremental mode so removed items are pruned
    syncCatalogMock.mockClear();
    await handleWebhook(
      {
        event_id: 'evt-lib-deleted',
        event_name: 'catalog.library.changed',
        payload: { library_id: '1', reason: 'scan', new: 0, updated: 0, missing: 1 },
      },
      { debounceMs: 500 },
    );
    await flushAllPendingSeriesSync();
    expect(syncCatalogMock).toHaveBeenCalledTimes(1);
    expect(syncCatalogMock.mock.calls[0]![0]?.incremental).toBe(false);
  });

  test('queues library sync when catalog.library.changed reports matched_files > 0 even if new=0', async () => {
    const syncCatalogMock = mock(async (opts?: any) => ({
      librariesScanned: opts?.libraryNames ?? [],
      totalSeriesScanned: 1,
      totalEpisodesScanned: 1,
      totalMoviesScanned: 0,
      catalogShowsCount: 1,
      catalogEpisodesCount: 1,
      lastUpdated: new Date().toISOString(),
    }));
    setCatalogSyncRunner(syncCatalogMock);

    await handleWebhook(
      {
        event_id: 'evt-lib-matched',
        event_name: 'catalog.library.changed',
        payload: { library_id: '1', reason: 'scan', new: 0, updated: 0, missing: 0, matched_files: 1 },
      },
      { debounceMs: 500 },
    );
    expect(getPendingLibrarySyncCount()).toBe(1);

    await flushAllPendingSeriesSync();
    expect(syncCatalogMock).toHaveBeenCalledTimes(1);
    expect(syncCatalogMock.mock.calls[0]![0]?.libraryNames).toEqual(['Anime']);
  });

  test('queues targeted series sync on Silo built-in content.added webhook for anime items only', async () => {
    const syncSeriesMock = mock(async (tvdbId: string, _opts?: any) => ({
      tvdbId,
      title: 'Attack on Titan',
      deleted: false,
      totalEpisodes: 1,
      prunedOverridesCount: 0,
    }));
    setSeriesSyncRunner(syncSeriesMock);

    await handleWebhook(
      {
        event: 'content.added',
        channel_id: 'ch-1',
        items: [
          {
            kind: 'episode',
            library_id: 4, // TV Shows (non-anime) -> skipped
            series_id: 'series-bb',
            series_title: 'Breaking Bad',
          },
          {
            kind: 'episode',
            library_id: 1, // Anime -> queued
            series_id: 'series-aot',
            series_title: 'Attack on Titan',
          },
        ],
      },
      { debounceMs: 500 },
    );

    expect(getPendingSeriesSyncCount()).toBe(1);
    await flushAllPendingSeriesSync();
    expect(syncSeriesMock).toHaveBeenCalledTimes(1);
    expect(syncSeriesMock.mock.calls[0]![0]).toBe('267440');
    expect(syncSeriesMock.mock.calls[0]![1]?.siloSeriesId).toBe('series-aot');
  });
});
