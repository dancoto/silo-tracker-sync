import { defaultSiloClient } from '../silo';
import { appConfig } from '../shared/config';
import { logger } from '../shared/logger';
import {
  syncSiloCatalog,
  syncSiloSeries,
  type CatalogSyncSummary,
  type SeriesSyncSummary,
} from './catalog';

export interface SeriesSyncQueueItem {
  tvdbId?: string;
  siloSeriesId?: string;
  seriesName?: string;
  itemType?: 'Episode' | 'Movie' | 'Series' | 'Other';
  libraryName?: string;
  debounceMs?: number;
  customCatalogPath?: string;
  customOverridesPath?: string;
}

export interface PendingSeriesSync {
  key: string;
  tvdbId?: string;
  siloSeriesId?: string;
  seriesName?: string;
  itemType?: 'Episode' | 'Movie' | 'Series' | 'Other';
  libraryName?: string;
  eventCount: number;
  timer?: ReturnType<typeof setTimeout>;
  customCatalogPath?: string;
  customOverridesPath?: string;
}

export interface LibrarySyncQueueItem {
  libraryId?: string;
  libraryName: string;
  hasDeletions?: boolean;
  debounceMs?: number;
  customCatalogPath?: string;
  customOverridesPath?: string;
}

interface PendingLibrarySync {
  key: string;
  libraryId?: string;
  libraryName: string;
  hasDeletions: boolean;
  eventCount: number;
  timer?: ReturnType<typeof setTimeout>;
  customCatalogPath?: string;
  customOverridesPath?: string;
}

const pendingQueue = new Map<string, PendingSeriesSync>();
const pendingLibraryQueue = new Map<string, PendingLibrarySync>();
export const DEFAULT_DEBOUNCE_MS = 20000; // 20 seconds default debounce for batch season/episode drops

let activeSyncSeries = syncSiloSeries;
let activeSyncCatalog = syncSiloCatalog;

export const setSeriesSyncRunner = (runner: typeof syncSiloSeries): void => {
  activeSyncSeries = runner;
};

export const resetSeriesSyncRunner = (): void => {
  activeSyncSeries = syncSiloSeries;
};

export const setCatalogSyncRunner = (runner: typeof syncSiloCatalog): void => {
  activeSyncCatalog = runner;
};

export const resetCatalogSyncRunner = (): void => {
  activeSyncCatalog = syncSiloCatalog;
};

/**
 * Returns the effective key for debouncing a series sync.
 * Favors TVDB ID (`tvdb:<id>`), falling back to Silo content ID (`silo:<id>`).
 */
export const getSeriesSyncKey = (tvdbId?: string, siloSeriesId?: string): string | null => {
  if (tvdbId) return `tvdb:${tvdbId}`;
  if (siloSeriesId) return `silo:${siloSeriesId}`;
  return null;
};

/**
 * Enqueues a series or movie to be synced after a trailing debounce window.
 */
export const enqueueSeriesSync = (item: SeriesSyncQueueItem): void => {
  if (appConfig?.silo?.continuous_sync?.enabled === false) {
    logger.debug('[ContinuousSync] Continuous sync is disabled in config. Ignoring item.');
    return;
  }

  const key = getSeriesSyncKey(item.tvdbId, item.siloSeriesId);
  if (!key) {
    logger.warn(
      `[ContinuousSync] Cannot enqueue series sync for "${item.seriesName ?? 'unknown'}": missing both TVDB ID and Silo Series ID.`,
    );
    return;
  }

  // Upgrade earlier silo:<id> entry if TVDB ID is now known
  if (item.tvdbId && item.siloSeriesId) {
    const siloKey = `silo:${item.siloSeriesId}`;
    const existingSilo = pendingQueue.get(siloKey);
    if (existingSilo && siloKey !== key) {
      if (existingSilo.timer) {
        clearTimeout(existingSilo.timer);
        existingSilo.timer = undefined;
      }
      pendingQueue.delete(siloKey);
      const existingTvdb = pendingQueue.get(key);
      if (existingTvdb) {
        existingTvdb.eventCount += existingSilo.eventCount;
      } else {
        pendingQueue.set(key, {
          ...existingSilo,
          key,
          tvdbId: item.tvdbId,
        });
      }
    }
  }

  const existing = pendingQueue.get(key);
  if (existing) {
    if (existing.timer) {
      clearTimeout(existing.timer);
      existing.timer = undefined;
    }
    existing.eventCount += 1;
    if (item.seriesName) existing.seriesName = item.seriesName;
    if (item.tvdbId) existing.tvdbId = item.tvdbId;
    if (item.siloSeriesId) existing.siloSeriesId = item.siloSeriesId;
    if (item.libraryName) existing.libraryName = item.libraryName;
    if (item.itemType) existing.itemType = item.itemType;
    if (item.customCatalogPath) existing.customCatalogPath = item.customCatalogPath;
    if (item.customOverridesPath) existing.customOverridesPath = item.customOverridesPath;
  } else {
    pendingQueue.set(key, {
      key,
      tvdbId: item.tvdbId,
      siloSeriesId: item.siloSeriesId,
      seriesName: item.seriesName,
      itemType: item.itemType,
      libraryName: item.libraryName,
      eventCount: 1,
      customCatalogPath: item.customCatalogPath,
      customOverridesPath: item.customOverridesPath,
    });
  }

  const entry = pendingQueue.get(key)!;
  const configuredDebounce =
    item.debounceMs ??
    appConfig?.silo?.continuous_sync?.debounce_ms ??
    (process.env.NODE_ENV === 'test' ? 0 : DEFAULT_DEBOUNCE_MS);

  if (configuredDebounce <= 0) {
    flushSeriesSync(key).catch((err) => {
      logger.error(`[ContinuousSync] Error executing immediate flush for "${key}":`, err);
    });
  } else {
    entry.timer = setTimeout(() => {
      flushSeriesSync(key).catch((err) => {
        logger.error(`[ContinuousSync] Error executing debounced flush for "${key}":`, err);
      });
    }, configuredDebounce);
  }
};

/**
 * Enqueues a debounced anime library catalog sync (triggered by Silo's `catalog.library.changed`).
 */
export const enqueueLibrarySync = (item: LibrarySyncQueueItem): void => {
  if (appConfig?.silo?.continuous_sync?.enabled === false) {
    logger.debug('[ContinuousSync] Continuous sync is disabled in config. Ignoring library change.');
    return;
  }

  const key = `lib:${item.libraryName.toLowerCase()}`;
  const existing = pendingLibraryQueue.get(key);
  if (existing) {
    if (existing.timer) {
      clearTimeout(existing.timer);
      existing.timer = undefined;
    }
    existing.eventCount += 1;
    existing.hasDeletions = existing.hasDeletions || Boolean(item.hasDeletions);
    if (item.libraryId) existing.libraryId = item.libraryId;
    if (item.customCatalogPath) existing.customCatalogPath = item.customCatalogPath;
    if (item.customOverridesPath) existing.customOverridesPath = item.customOverridesPath;
  } else {
    pendingLibraryQueue.set(key, {
      key,
      libraryId: item.libraryId,
      libraryName: item.libraryName,
      hasDeletions: Boolean(item.hasDeletions),
      eventCount: 1,
      customCatalogPath: item.customCatalogPath,
      customOverridesPath: item.customOverridesPath,
    });
  }

  const entry = pendingLibraryQueue.get(key)!;
  const configuredDebounce =
    item.debounceMs ??
    appConfig?.silo?.continuous_sync?.debounce_ms ??
    (process.env.NODE_ENV === 'test' ? 0 : DEFAULT_DEBOUNCE_MS);

  if (configuredDebounce <= 0) {
    flushLibrarySync(key).catch((err) => {
      logger.error(`[ContinuousSync] Error executing immediate library flush for "${key}":`, err);
    });
  } else {
    entry.timer = setTimeout(() => {
      flushLibrarySync(key).catch((err) => {
        logger.error(`[ContinuousSync] Error executing debounced library flush for "${key}":`, err);
      });
    }, configuredDebounce);
  }
};

export const flushLibrarySync = async (key: string): Promise<CatalogSyncSummary | null> => {
  const pending = pendingLibraryQueue.get(key);
  if (!pending) return null;

  if (pending.timer) {
    clearTimeout(pending.timer);
    pending.timer = undefined;
  }
  pendingLibraryQueue.delete(key);

  logger.info(
    `[ContinuousSync] Debounce expired for anime library "${pending.libraryName}" (${pending.eventCount} event(s)). Syncing library from Silo...`,
  );

  try {
    return await activeSyncCatalog({
      libraryNames: [pending.libraryName],
      incremental: !pending.hasDeletions,
      pruneDeletedOverrides: true,
      autoMapSequentialOverrides: true,
      customCatalogPath: pending.customCatalogPath,
      customOverridesPath: pending.customOverridesPath,
    });
  } catch (err) {
    logger.error(`[ContinuousSync] Error syncing library "${pending.libraryName}":`, err);
    return null;
  }
};

/**
 * Immediately flushes a specific pending series sync by key.
 */
export const flushSeriesSync = async (key: string): Promise<SeriesSyncSummary | null> => {
  const pending = pendingQueue.get(key);
  if (!pending) return null;

  if (pending.timer) {
    clearTimeout(pending.timer);
    pending.timer = undefined;
  }
  pendingQueue.delete(key);

  let tvdbId = pending.tvdbId;
  const siloSeriesId = pending.siloSeriesId;

  if (!tvdbId && siloSeriesId) {
    try {
      const fetched = await defaultSiloClient.getSeriesProviderIds(siloSeriesId, {
        forceRefresh: true,
      });
      if (fetched?.tvdb) {
        tvdbId = fetched.tvdb;
      }
    } catch (err) {
      logger.warn(
        `[ContinuousSync] Failed resolving provider IDs for Silo item ${siloSeriesId}:`,
        err,
      );
    }
  }

  const seriesTitle = pending.seriesName ?? tvdbId ?? siloSeriesId ?? 'Unknown Show';
  logger.info(
    `[ContinuousSync] Debounce expired for "${seriesTitle}" (${pending.eventCount} event(s)). Syncing series from Silo...`,
  );

  try {
    const summary = await activeSyncSeries(tvdbId || '', {
      siloSeriesId,
      libraryName: pending.libraryName,
      customCatalogPath: pending.customCatalogPath,
      customOverridesPath: pending.customOverridesPath,
    });

    if (summary.deleted) {
      logger.info(
        `[ContinuousSync] Series "${summary.title}" was marked as deleted or no longer found in Silo.` +
          (summary.prunedOverridesCount > 0
            ? ` Pruned ${summary.prunedOverridesCount} orphaned overrides.`
            : ''),
      );
    } else {
      const extraNotices: string[] = [];
      if (summary.prunedOverridesCount > 0) {
        extraNotices.push(`Pruned ${summary.prunedOverridesCount} orphaned overrides.`);
      }
      if (summary.autoMappedOverridesCount && summary.autoMappedOverridesCount > 0) {
        extraNotices.push(
          `Auto-mapped ${summary.autoMappedOverridesCount} sequential episode override(s).`,
        );
      }
      logger.info(
        `[ContinuousSync] Successfully synced "${summary.title}" (TVDB: ${summary.tvdbId}, ${summary.totalEpisodes} episode(s)) to catalog.` +
          (extraNotices.length > 0 ? ` ${extraNotices.join(' ')}` : ''),
      );
    }

    return summary;
  } catch (err) {
    logger.error(`[ContinuousSync] Error syncing series "${seriesTitle}":`, err);
    return null;
  }
};

/**
 * Flushes all pending series and library syncs (useful during app shutdown or tests).
 */
export const flushAllPendingSeriesSync = async (): Promise<void> => {
  const seriesKeys = Array.from(pendingQueue.keys());
  for (const key of seriesKeys) {
    await flushSeriesSync(key);
  }
  const libraryKeys = Array.from(pendingLibraryQueue.keys());
  for (const key of libraryKeys) {
    await flushLibrarySync(key);
  }
};

/**
 * Clears all pending timers and queue items without executing them.
 */
export const clearSeriesSyncQueue = (): void => {
  for (const pending of pendingQueue.values()) {
    if (pending.timer) {
      clearTimeout(pending.timer);
      pending.timer = undefined;
    }
  }
  pendingQueue.clear();

  for (const pending of pendingLibraryQueue.values()) {
    if (pending.timer) {
      clearTimeout(pending.timer);
      pending.timer = undefined;
    }
  }
  pendingLibraryQueue.clear();
};

export const getPendingSeriesSyncCount = (): number => {
  return pendingQueue.size;
};

export const getPendingSeriesSyncKeys = (): string[] => {
  return Array.from(pendingQueue.keys());
};

export const getPendingLibrarySyncCount = (): number => {
  return pendingLibraryQueue.size;
};
