import {
  defaultSiloClient,
  isAnimeLibrary,
  isExcludedLibrary,
  isPrivateAnimeLibrary,
  type SiloAdminCatalogItem,
  type SiloLibrary,
} from '../silo';
import { appConfig } from '../shared/config';
import { logger } from '../shared/logger';
import {
  deleteSingleShowFromDb,
  getSingleShowFromDb,
  loadCatalog,
  saveCatalog,
  saveSingleShowToDb,
} from './catalog-store';
import type {
  AnimeCatalog,
  CatalogData,
  CatalogShow,
  CatalogSyncOptions,
  CatalogSyncSummary,
  SeriesSyncOptions,
  SeriesSyncSummary,
} from './catalog-types';
import { autoMapSequentialOverrides } from './auto-map';
import { pruneOrphanedOverrides } from './prune';

const INCREMENTAL_LOOKBACK_BUFFER_MS = 5 * 60 * 1000; // 5-minute cushion for clock skew / async match latency
const MAX_INCREMENTAL_TARGETS = 15; // Fall back to full library scan for large bulk imports

let catalogSyncMutex: Promise<unknown> = Promise.resolve();

const withCatalogSyncMutex = <T>(fn: () => Promise<T>): Promise<T> => {
  const next = catalogSyncMutex.then(fn, fn);
  catalogSyncMutex = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
};

const resolveEffectiveShowKey = (item: SiloAdminCatalogItem): string => {
  if (item.tvdb_id) return String(item.tvdb_id).trim();
  if (item.tmdb_id) return `tmdb-${String(item.tmdb_id).trim()}`;
  return `silo-${String(item.content_id).trim()}`;
};

/**
 * Attempts a fast incremental library sync using Silo's `added_after` filter so
 * newly added episodes/movies only re-sync their affected series instead of the whole library.
 * Returns null when a full library scan should run instead.
 */
const tryIncrementalLibrarySync = async (
  library: SiloLibrary,
  options: CatalogSyncOptions,
): Promise<CatalogSyncSummary | null> => {
  const existing = loadCatalog(options.customCatalogPath);
  const existingShowsCount = Object.keys(existing.shows).length;
  if (!existing.lastUpdated || existingShowsCount === 0) {
    logger.debug(
      `[Catalog] No existing catalog baseline for incremental sync of "${library.name}"; running full library scan.`,
    );
    return null;
  }

  const lastUpdatedMs = Date.parse(existing.lastUpdated);
  if (Number.isNaN(lastUpdatedMs)) {
    return null;
  }

  const addedAfter = new Date(
    Math.max(0, lastUpdatedMs - INCREMENTAL_LOOKBACK_BUFFER_MS),
  ).toISOString();

  const libType = (library.type ?? '').toLowerCase();
  const scanSeriesAndEpisodes = libType !== 'movies' && libType !== 'movie';
  const scanMovies = libType !== 'series' && libType !== 'tv';

  const newEpisodes = scanSeriesAndEpisodes
    ? await defaultSiloClient.listLibraryItems(library.id, 'episode', { addedAfter })
    : [];
  const newMovies = scanMovies
    ? await defaultSiloClient.listLibraryItems(library.id, 'movie', { addedAfter })
    : [];

  const affectedSeriesIds = new Set<string>();
  const affectedMovieIds = new Set<string>();

  for (const ep of newEpisodes) {
    if (!ep.series_id) {
      logger.debug(
        `[Catalog] Incremental episode "${ep.content_id}" is missing series_id; falling back to full library scan.`,
      );
      return null;
    }
    affectedSeriesIds.add(ep.series_id);
  }
  for (const movie of newMovies) {
    affectedMovieIds.add(movie.content_id);
  }

  const totalTargets = affectedSeriesIds.size + affectedMovieIds.size;
  if (totalTargets === 0) {
    logger.info(
      `[Catalog] Incremental check for "${library.name}" found 0 items added since ${addedAfter}; falling back to full library scan.`,
    );
    return null;
  }
  if (totalTargets > MAX_INCREMENTAL_TARGETS) {
    logger.info(
      `[Catalog] Incremental check for "${library.name}" found ${totalTargets} affected show(s)/movie(s) (> ${MAX_INCREMENTAL_TARGETS}); running full library scan.`,
    );
    return null;
  }

  logger.info(
    `[Catalog] Incremental sync for "${library.name}" (ID: ${library.id}): syncing ${totalTargets} affected title(s) added since ${addedAfter}...`,
  );

  let prunedOverridesCount = 0;
  let autoMappedOverridesCount = 0;

  for (const seriesId of affectedSeriesIds) {
    const res = await executeSyncSiloSeries('', {
      siloSeriesId: seriesId,
      libraryName: library.name,
      pruneDeletedOverrides: options.pruneDeletedOverrides,
      autoMapSequentialOverrides: options.autoMapSequentialOverrides,
      customCatalogPath: options.customCatalogPath,
      customOverridesPath: options.customOverridesPath,
    });
    prunedOverridesCount += res.prunedOverridesCount;
    autoMappedOverridesCount += res.autoMappedOverridesCount ?? 0;
  }

  for (const movieId of affectedMovieIds) {
    const res = await executeSyncSiloSeries('', {
      siloSeriesId: movieId,
      libraryName: library.name,
      pruneDeletedOverrides: options.pruneDeletedOverrides,
      autoMapSequentialOverrides: options.autoMapSequentialOverrides,
      customCatalogPath: options.customCatalogPath,
      customOverridesPath: options.customOverridesPath,
    });
    prunedOverridesCount += res.prunedOverridesCount;
    autoMappedOverridesCount += res.autoMappedOverridesCount ?? 0;
  }

  const updatedCatalog = loadCatalog(options.customCatalogPath);
  let catalogEpisodesCount = 0;
  for (const show of Object.values(updatedCatalog.shows)) {
    for (const season of Object.values(show.seasons)) {
      catalogEpisodesCount += Object.keys(season.episodes).length;
    }
  }

  return {
    librariesScanned: [library.name],
    totalSeriesScanned: affectedSeriesIds.size,
    totalEpisodesScanned: newEpisodes.length,
    totalMoviesScanned: affectedMovieIds.size,
    catalogShowsCount: Object.keys(updatedCatalog.shows).length,
    catalogEpisodesCount,
    lastUpdated: updatedCatalog.lastUpdated || new Date().toISOString(),
    prunedOverridesCount,
    prunedShowsCount: 0,
    autoMappedOverridesCount,
    incremental: true,
  };
};

/**
 * Scans Silo anime libraries via /api/v2/libraries and /api/v2/admin/catalog/items
 * and updates the anime catalog cache.
 * Optionally prunes orphaned overrides and auto-maps sequential episodes in numbered seasons.
 * Serialized via catalogSyncMutex to prevent races with single-series syncs.
 */
export const syncSiloCatalog = (
  options?: CatalogSyncOptions,
): Promise<CatalogSyncSummary> => withCatalogSyncMutex(() => executeSyncSiloCatalog(options));

const executeSyncSiloCatalog = async (
  options?: CatalogSyncOptions,
): Promise<CatalogSyncSummary> => {
  const siloConfig = appConfig.silo;
  if (!siloConfig?.url || !siloConfig?.api_key) {
    throw new Error('Silo is not configured in config.toml (missing url or api_key).');
  }

  // 1. Fetch libraries and identify anime libraries
  const libraries = await defaultSiloClient.getLibraries({ forceRefresh: true });
  const enabledLibraries = libraries.filter((lib) => lib.enabled !== false);

  let targetLibraries = enabledLibraries.filter((lib) => isAnimeLibrary(lib.name));
  if (options?.libraryNames && options.libraryNames.length > 0) {
    const selected = options.libraryNames.map((n) => n.toLowerCase());
    targetLibraries = enabledLibraries.filter(
      (lib) => selected.includes(lib.name.toLowerCase()) && !isExcludedLibrary(lib.name),
    );
  }

  if (targetLibraries.length === 0) {
    throw new Error('No anime libraries found matching criteria in Silo.');
  }

  // Fast path: when triggered incrementally for a single library with no deletions,
  // query only recently added items via `added_after` and sync just those series/movies.
  if (options?.incremental && targetLibraries.length === 1) {
    const incrementalSummary = await tryIncrementalLibrarySync(targetLibraries[0]!, options);
    if (incrementalSummary) {
      return incrementalSummary;
    }
  }

  const shows: AnimeCatalog = {};
  let totalSeriesScanned = 0;
  let totalEpisodesScanned = 0;
  let totalMoviesScanned = 0;

  for (const library of targetLibraries) {
    logger.info(`[Catalog] Scanning Silo anime library "${library.name}" (ID: ${library.id})...`);
    const isPrivate = isPrivateAnimeLibrary(library.name);
    const libType = (library.type ?? '').toLowerCase();
    const scanSeriesAndEpisodes = libType !== 'movies' && libType !== 'movie';
    const scanMovies = libType !== 'series' && libType !== 'tv';

    // 2. Scan Series
    const seriesItems = scanSeriesAndEpisodes
      ? await defaultSiloClient.listLibraryItems(library.id, 'series')
      : [];
    totalSeriesScanned += seriesItems.length;

    const seriesMap = new Map<string, { name: string; tvdbId: string; tmdbId?: string }>();
    for (const s of seriesItems) {
      const effectiveKey = resolveEffectiveShowKey(s);
      seriesMap.set(s.content_id, {
        name: s.title,
        tvdbId: effectiveKey,
        tmdbId: s.tmdb_id || undefined,
      });

      if (!shows[effectiveKey]) {
        shows[effectiveKey] = {
          tvdbId: effectiveKey,
          title: s.title,
          tmdbId: s.tmdb_id || undefined,
          siloSeriesId: s.content_id,
          isPrivate,
          libraryName: library.name,
          seasons: {},
        };
      } else {
        if (isPrivate) shows[effectiveKey].isPrivate = true;
        if (!shows[effectiveKey].libraryName) shows[effectiveKey].libraryName = library.name;
      }
    }

    // 3. Scan Episodes (admin/catalog/items only returns present playable episodes)
    const episodes = scanSeriesAndEpisodes
      ? await defaultSiloClient.listLibraryItems(library.id, 'episode')
      : [];
    totalEpisodesScanned += episodes.length;

    for (const ep of episodes) {
      const seasonNum = ep.season_number ?? 0;
      const episodeNum = ep.episode_number ?? 1;

      const sInfo = ep.series_id ? seriesMap.get(ep.series_id) : undefined;
      const tvdbId =
        sInfo?.tvdbId ||
        (ep.tvdb_id
          ? String(ep.tvdb_id).trim()
          : ep.series_id
            ? `silo-${String(ep.series_id).trim()}`
            : undefined);
      if (!tvdbId) continue;

      let show = shows[tvdbId];
      if (!show) {
        show = {
          tvdbId,
          title: sInfo?.name ?? ep.series_title ?? 'Unknown Series',
          tmdbId: sInfo?.tmdbId,
          siloSeriesId: ep.series_id,
          isPrivate,
          libraryName: library.name,
          seasons: {},
        };
        shows[tvdbId] = show;
      } else {
        if (isPrivate) show.isPrivate = true;
        if (!show.libraryName) show.libraryName = library.name;
      }

      const sKey = String(seasonNum);
      const eKey = String(episodeNum);

      let season = show.seasons[sKey];
      if (!season) {
        season = {
          seasonNumber: seasonNum,
          episodes: {},
        };
        show.seasons[sKey] = season;
      }

      if (!season.episodes[eKey]) {
        const firstVersion = ep.versions?.find((v) => v.file_path) ?? ep.versions?.[0];
        const hasFile = ep.versions ? ep.versions.length > 0 : true;
        season.episodes[eKey] = {
          episodeNumber: episodeNum,
          name: ep.title || `Episode ${episodeNum}`,
          siloEpisodeId: ep.content_id,
          tvdbEpisodeId: ep.tvdb_id || undefined,
          locationType: hasFile ? 'FileSystem' : 'Virtual',
          path: firstVersion?.file_path,
          exists: hasFile,
        };
      }
    }

    // 4. Scan Movies
    const movies = scanMovies
      ? await defaultSiloClient.listLibraryItems(library.id, 'movie')
      : [];
    totalMoviesScanned += movies.length;

    for (const movie of movies) {
      const effectiveKey = resolveEffectiveShowKey(movie);

      let show = shows[effectiveKey];
      if (!show) {
        show = {
          tvdbId: effectiveKey,
          title: movie.title,
          tmdbId: movie.tmdb_id || undefined,
          siloSeriesId: movie.content_id,
          isMovie: true,
          isPrivate,
          libraryName: library.name,
          seasons: {},
        };
        shows[effectiveKey] = show;
      } else {
        show.isMovie = true;
        if (isPrivate) show.isPrivate = true;
        if (!show.libraryName) show.libraryName = library.name;
      }

      let season0 = show.seasons['0'];
      if (!season0) {
        season0 = {
          seasonNumber: 0,
          episodes: {},
        };
        show.seasons['0'] = season0;
      }

      if (!season0.episodes['1']) {
        const firstVersion = movie.versions?.find((v) => v.file_path) ?? movie.versions?.[0];
        const hasFile = movie.versions ? movie.versions.length > 0 : true;
        season0.episodes['1'] = {
          episodeNumber: 1,
          name: movie.title || 'Movie',
          siloEpisodeId: movie.content_id,
          locationType: hasFile ? 'FileSystem' : 'Virtual',
          path: firstVersion?.file_path,
          exists: hasFile,
        };
      }
    }
  }

  // Prune any shows that ended up with 0 episodes
  for (const [tvdbId, show] of Object.entries(shows)) {
    if (Object.keys(show.seasons).length === 0) {
      delete shows[tvdbId];
    }
  }

  // If this was a partial library sync, merge into the existing catalog instead of overwriting other libraries
  const isPartialLibrarySync = Boolean(options?.libraryNames && options.libraryNames.length > 0);
  const scannedLibNamesLower = new Set(targetLibraries.map((l) => l.name.toLowerCase()));

  let finalShows: AnimeCatalog = shows;
  if (isPartialLibrarySync) {
    const existing = loadCatalog(options?.customCatalogPath);
    const merged: AnimeCatalog = {};
    for (const [k, existingShow] of Object.entries(existing.shows)) {
      const existingLib = existingShow.libraryName?.toLowerCase();
      if (!existingLib || !scannedLibNamesLower.has(existingLib)) {
        merged[k] = existingShow;
      }
    }
    for (const [k, newShow] of Object.entries(shows)) {
      merged[k] = newShow;
    }
    finalShows = merged;
  }

  let catalogEpisodesCount = 0;
  for (const show of Object.values(finalShows)) {
    for (const season of Object.values(show.seasons)) {
      catalogEpisodesCount += Object.keys(season.episodes).length;
    }
  }

  const lastUpdated = new Date().toISOString();
  const catalogData: CatalogData = {
    lastUpdated,
    shows: finalShows,
  };

  saveCatalog(catalogData, options?.customCatalogPath);

  let prunedOverridesCount = 0;
  let prunedShowsCount = 0;

  if (options?.pruneDeletedOverrides) {
    const pruneRes = pruneOrphanedOverrides({
      catalog: catalogData,
      customCatalogPath: options?.customCatalogPath,
      customOverridesPath: options?.customOverridesPath,
    });
    prunedOverridesCount = pruneRes.prunedEpisodesCount;
    prunedShowsCount = pruneRes.prunedShowsCount;
  }

  let autoMappedOverridesCount = 0;
  if (options?.autoMapSequentialOverrides !== false) {
    const autoMapRes = autoMapSequentialOverrides({
      catalog: catalogData,
      customCatalogPath: options?.customCatalogPath,
      customOverridesPath: options?.customOverridesPath,
    });
    autoMappedOverridesCount = autoMapRes.mappedEpisodesCount;
  }

  const summary: CatalogSyncSummary = {
    librariesScanned: targetLibraries.map((l) => l.name),
    totalSeriesScanned,
    totalEpisodesScanned,
    totalMoviesScanned,
    catalogShowsCount: Object.keys(finalShows).length,
    catalogEpisodesCount,
    lastUpdated,
    prunedOverridesCount,
    prunedShowsCount,
    autoMappedOverridesCount,
  };

  logger.info(
    `[Catalog] Successfully synced Silo catalog: ${summary.catalogShowsCount} shows, ${summary.catalogEpisodesCount} episodes` +
      (prunedOverridesCount > 0 ? ` (pruned ${prunedOverridesCount} deleted overrides)` : '') +
      (autoMappedOverridesCount > 0
        ? ` (auto-mapped ${autoMappedOverridesCount} sequential overrides)`
        : ''),
  );

  return summary;
};

/**
 * Scans a single anime series or movie from Silo and updates it in the catalog.
 * Serialized via catalogSyncMutex to prevent concurrent write race conditions.
 */
export const syncSiloSeries = (
  tvdbId: string,
  options?: SeriesSyncOptions,
): Promise<SeriesSyncSummary> =>
  withCatalogSyncMutex(() => executeSyncSiloSeries(tvdbId, options));

const executeSyncSiloSeries = async (
  tvdbId: string,
  options?: SeriesSyncOptions,
): Promise<SeriesSyncSummary> => {
    const siloConfig = appConfig.silo;
    if (!siloConfig?.url || !siloConfig?.api_key) {
      throw new Error('Silo configuration (url, api_key) is required for syncing series.');
    }

    const existingShow = tvdbId ? getSingleShowFromDb(tvdbId, options?.customCatalogPath) : null;

    let item: SiloAdminCatalogItem | null = null;

    // 1. If we have a Silo content_id (from options, catalog, or silo- fallback key), fetch directly
    const targetSeriesId =
      options?.siloSeriesId ||
      existingShow?.siloSeriesId ||
      (tvdbId?.startsWith('silo-') ? tvdbId.slice('silo-'.length) : undefined);

    if (targetSeriesId) {
      item = await defaultSiloClient.getCatalogItem(targetSeriesId, { forceRefresh: true });
    }

    // 2. If not found directly by content_id, locate in Silo anime libraries by TVDB/TMDB/content ID
    if (!item && tvdbId) {
      const libraries = await defaultSiloClient.getLibraries({ forceRefresh: true });
      const targetLibraries = libraries.filter(
        (lib) => lib.enabled !== false && isAnimeLibrary(lib.name),
      );

      for (const lib of targetLibraries) {
        for (const itemType of ['series', 'movie'] as const) {
          const items = await defaultSiloClient.listLibraryItems(lib.id, itemType);
          const found = items.find((it) => {
            if (it.tvdb_id && String(it.tvdb_id) === String(tvdbId)) return true;
            if (tvdbId.startsWith('tmdb-')) {
              return Boolean(it.tmdb_id && String(it.tmdb_id) === tvdbId.slice('tmdb-'.length));
            }
            if (tvdbId.startsWith('silo-')) {
              return String(it.content_id) === tvdbId.slice('silo-'.length);
            }
            return false;
          });
          if (found) {
            item = found;
            break;
          }
        }
        if (item) break;
      }
    }

    // 3. If item is not found in Silo at all, mark deleted and prune
    if (!item) {
      logger.info(`[Catalog] Series ${tvdbId || targetSeriesId} was not found in Silo.`);

      if (tvdbId) {
        deleteSingleShowFromDb(tvdbId, options?.customCatalogPath);
      }

      let prunedOverridesCount = 0;
      if (options?.pruneDeletedOverrides !== false) {
        const pruneRes = pruneOrphanedOverrides({
          customCatalogPath: options?.customCatalogPath,
          customOverridesPath: options?.customOverridesPath,
        });
        prunedOverridesCount = pruneRes.prunedEpisodesCount;
      }

      return {
        tvdbId: tvdbId || '',
        title: existingShow?.title || `Show ${tvdbId || targetSeriesId || ''}`,
        deleted: true,
        totalEpisodes: 0,
        prunedOverridesCount,
      };
    }

    // 4. Construct updated CatalogShow
    const effectiveTvdbId = String(tvdbId || resolveEffectiveShowKey(item));
    if (!effectiveTvdbId) {
      logger.warn(
        `[Catalog] Item "${item.title}" (ID: ${item.content_id}) has no TVDB or fallback ID in Silo. Skipping catalog sync.`,
      );
      return {
        tvdbId: '',
        title: item.title,
        deleted: false,
        totalEpisodes: 0,
        prunedOverridesCount: 0,
      };
    }

    const resolvedLibraryName =
      options?.libraryName ??
      (await defaultSiloClient.pickBestLibraryName(item.library_ids)) ??
      existingShow?.libraryName;
    const isPrivate =
      existingShow?.isPrivate ??
      (resolvedLibraryName ? isPrivateAnimeLibrary(resolvedLibraryName) : false);

    const isMovie = item.type?.toLowerCase() === 'movie';
    const show: CatalogShow = {
      tvdbId: effectiveTvdbId,
      title: item.title,
      tmdbId: item.tmdb_id || undefined,
      siloSeriesId: item.content_id,
      isMovie,
      isPrivate,
      libraryName: resolvedLibraryName,
      seasons: {},
    };

    if (isMovie) {
      const firstVersion = item.versions?.find((v) => v.file_path) ?? item.versions?.[0];
      const hasFile = item.versions ? item.versions.length > 0 : true;
      show.seasons['0'] = {
        seasonNumber: 0,
        episodes: {
          '1': {
            episodeNumber: 1,
            name: item.title || 'Movie',
            siloEpisodeId: item.content_id,
            locationType: hasFile ? 'FileSystem' : 'Virtual',
            path: firstVersion?.file_path,
            exists: hasFile,
          },
        },
      };
    } else {
      // Fast path: fetch only this series' seasons & episodes instead of scanning the entire library
      const targeted = await defaultSiloClient.getSeriesEpisodesTargeted(
        item.content_id,
        item.library_ids?.[0],
      );

      let episodesToProcess: SiloAdminCatalogItem[];
      const seasonNames = targeted?.seasonNames ?? new Map<number, string>();

      if (targeted) {
        episodesToProcess = targeted.episodes;
      } else {
        // Fallback: scan library episodes when viewer-scoped series endpoints aren't accessible
        const libraryIdsToScan = item.library_ids?.length
          ? item.library_ids
          : (await defaultSiloClient.getLibraries())
              .filter((lib) => lib.enabled !== false && isAnimeLibrary(lib.name))
              .map((lib) => lib.id);

        episodesToProcess = [];
        for (const libId of libraryIdsToScan) {
          const episodes = await defaultSiloClient.listLibraryItems(libId, 'episode');
          for (const ep of episodes) {
            if (ep.series_id === item.content_id) {
              episodesToProcess.push(ep);
            }
          }
        }
      }

      for (const ep of episodesToProcess) {
        const seasonNum = ep.season_number ?? 0;
        const episodeNum = ep.episode_number ?? 1;
        const sKey = String(seasonNum);
        const eKey = String(episodeNum);

        if (!show.seasons[sKey]) {
          show.seasons[sKey] = {
            seasonNumber: seasonNum,
            name: seasonNames.get(seasonNum) || undefined,
            episodes: {},
          };
        }

        const firstVersion = ep.versions?.find((v) => v.file_path) ?? ep.versions?.[0];
        const hasFile = ep.versions ? ep.versions.length > 0 : true;
        show.seasons[sKey].episodes[eKey] = {
          episodeNumber: episodeNum,
          name: ep.title || `Episode ${episodeNum}`,
          siloEpisodeId: ep.content_id,
          tvdbEpisodeId: ep.tvdb_id || undefined,
          locationType: hasFile ? 'FileSystem' : 'Virtual',
          path: firstVersion?.file_path,
          exists: hasFile,
        };
      }
    }

    let totalEpisodes = 0;
    for (const s of Object.values(show.seasons)) {
      totalEpisodes += Object.keys(s.episodes).length;
    }

    if (totalEpisodes === 0) {
      deleteSingleShowFromDb(effectiveTvdbId, options?.customCatalogPath);
    } else {
      saveSingleShowToDb(show, options?.customCatalogPath);
    }

    // 5. Prune overrides if files were removed/renumbered
    let prunedOverridesCount = 0;
    if (options?.pruneDeletedOverrides !== false) {
      const pruneRes = pruneOrphanedOverrides({
        customCatalogPath: options?.customCatalogPath,
        customOverridesPath: options?.customOverridesPath,
      });
      prunedOverridesCount = pruneRes.prunedEpisodesCount;
    }

    // 6. Auto-map newly added sequential episodes in numbered seasons
    let autoMappedOverridesCount = 0;
    if (totalEpisodes > 0 && options?.autoMapSequentialOverrides !== false) {
      const autoMapRes = autoMapSequentialOverrides({
        catalog: {
          lastUpdated: new Date().toISOString(),
          shows: { [effectiveTvdbId]: show },
        },
        targetTvdbId: effectiveTvdbId,
        customCatalogPath: options?.customCatalogPath,
        customOverridesPath: options?.customOverridesPath,
      });
      autoMappedOverridesCount = autoMapRes.mappedEpisodesCount;
    }

    logger.info(
      `[Catalog] Successfully synced series "${show.title}" (${effectiveTvdbId}) from Silo: ${totalEpisodes} episodes` +
        (prunedOverridesCount > 0 ? ` (pruned ${prunedOverridesCount} deleted overrides)` : '') +
        (autoMappedOverridesCount > 0
          ? ` (auto-mapped ${autoMappedOverridesCount} sequential overrides)`
          : ''),
    );

    return {
      tvdbId: effectiveTvdbId,
      title: show.title,
      show,
      deleted: false,
      totalEpisodes,
      prunedOverridesCount,
      autoMappedOverridesCount,
    };
};
