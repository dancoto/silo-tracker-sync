import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import { appConfig } from '../shared/config';
import {
  clearSeriesSyncQueue,
  enqueueLibrarySync,
  enqueueSeriesSync,
  flushAllPendingSeriesSync,
  getPendingLibrarySyncCount,
  getPendingSeriesSyncCount,
  getPendingSeriesSyncKeys,
  getSeriesSyncKey,
  resetCatalogSyncRunner,
  resetSeriesSyncRunner,
  setCatalogSyncRunner,
  setSeriesSyncRunner,
} from './series-debouncer';

describe('Series & Library Debouncer', () => {
  let originalConfig: any;
  let syncSeriesMock: any;
  let syncCatalogMock: any;

  beforeEach(() => {
    clearSeriesSyncQueue();
    originalConfig = JSON.parse(JSON.stringify(appConfig));
    appConfig.silo = {
      url: 'http://mock-silo:8080',
      api_key: 'sa_mock_key',
      continuous_sync: {
        enabled: true,
        debounce_ms: 50,
      },
    };

    syncSeriesMock = mock(async (tvdbId: string, _options?: any) => {
      return {
        tvdbId,
        title: `Mock Show ${tvdbId}`,
        deleted: false,
        totalEpisodes: 12,
        prunedOverridesCount: 0,
      };
    });
    syncCatalogMock = mock(async (options?: any) => {
      return {
        librariesScanned: options?.libraryNames ?? [],
        totalSeriesScanned: 1,
        totalEpisodesScanned: 12,
        totalMoviesScanned: 0,
        catalogShowsCount: 1,
        catalogEpisodesCount: 12,
        lastUpdated: new Date().toISOString(),
      };
    });
    setSeriesSyncRunner(syncSeriesMock);
    setCatalogSyncRunner(syncCatalogMock);
  });

  afterEach(() => {
    clearSeriesSyncQueue();
    resetSeriesSyncRunner();
    resetCatalogSyncRunner();
    appConfig.silo = originalConfig.silo;
  });

  test('getSeriesSyncKey prioritizes TVDB ID over Silo ID', () => {
    expect(getSeriesSyncKey('82310', 'series-1')).toBe('tvdb:82310');
    expect(getSeriesSyncKey(undefined, 'series-1')).toBe('silo:series-1');
    expect(getSeriesSyncKey(undefined, undefined)).toBeNull();
  });

  test('enqueueSeriesSync debounces multiple updates for the same series', async () => {
    enqueueSeriesSync({
      tvdbId: '82310',
      siloSeriesId: 'series-guid-1',
      seriesName: 'Princess Lover!',
      itemType: 'Episode',
      debounceMs: 60,
    });
    enqueueSeriesSync({
      tvdbId: '82310',
      siloSeriesId: 'series-guid-1',
      seriesName: 'Princess Lover!',
      itemType: 'Episode',
      debounceMs: 60,
    });

    expect(getPendingSeriesSyncCount()).toBe(1);
    expect(getPendingSeriesSyncKeys()).toEqual(['tvdb:82310']);
    expect(syncSeriesMock).not.toHaveBeenCalled();

    await new Promise((resolve) => setTimeout(resolve, 80));

    expect(getPendingSeriesSyncCount()).toBe(0);
    expect(syncSeriesMock).toHaveBeenCalledTimes(1);
    expect(syncSeriesMock.mock.calls[0][0]).toBe('82310');
    expect(syncSeriesMock.mock.calls[0][1]?.siloSeriesId).toBe('series-guid-1');
  });

  test('enqueueSeriesSync upgrades Silo ID entry into TVDB ID entry when discovered', async () => {
    enqueueSeriesSync({
      siloSeriesId: 'silo-series-xyz',
      seriesName: 'New Show',
      debounceMs: 100,
    });
    expect(getPendingSeriesSyncKeys()).toEqual(['silo:silo-series-xyz']);

    enqueueSeriesSync({
      tvdbId: '998877',
      siloSeriesId: 'silo-series-xyz',
      seriesName: 'New Show',
      debounceMs: 100,
    });
    expect(getPendingSeriesSyncKeys()).toEqual(['tvdb:998877']);

    await flushAllPendingSeriesSync();
    expect(syncSeriesMock).toHaveBeenCalledTimes(1);
    expect(syncSeriesMock.mock.calls[0][0]).toBe('998877');
  });

  test('enqueueLibrarySync debounces multiple scans of the same anime library', async () => {
    enqueueLibrarySync({ libraryId: '3', libraryName: 'Anime', debounceMs: 50 });
    enqueueLibrarySync({ libraryId: '3', libraryName: 'Anime', debounceMs: 50 });
    expect(getPendingLibrarySyncCount()).toBe(1);

    await flushAllPendingSeriesSync();
    expect(getPendingLibrarySyncCount()).toBe(0);
    expect(syncCatalogMock).toHaveBeenCalledTimes(1);
    expect(syncCatalogMock.mock.calls[0][0]?.libraryNames).toEqual(['Anime']);
  });

  test('skips queueing when continuous_sync.enabled is false', () => {
    appConfig.silo!.continuous_sync = { enabled: false };

    enqueueSeriesSync({
      tvdbId: '82310',
      seriesName: 'Disabled Show',
      debounceMs: 10,
    });
    enqueueLibrarySync({
      libraryId: '3',
      libraryName: 'Anime',
      debounceMs: 10,
    });

    expect(getPendingSeriesSyncCount()).toBe(0);
    expect(getPendingLibrarySyncCount()).toBe(0);
  });
});
