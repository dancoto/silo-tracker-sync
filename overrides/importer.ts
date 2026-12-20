import { copyFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { defaultAnimeResolver } from '../anime';
import {
  TvdbOverridesIndex,
  type RawEpisodeOverride,
  type RawSeasonOverride,
  type RawTvdbOverrides,
} from '../anime/tvdb-overrides';
import {
  defaultSiloClient,
  isAnimeLibrary,
  isExcludedLibrary,
  type SiloAdminCatalogItem,
} from '../silo';
import { appConfig } from '../shared/config';
import { logger } from '../shared/logger';

export interface ImportSummary {
  librariesScanned: string[];
  totalSeriesScanned: number;
  totalEpisodesScanned: number;
  totalMoviesScanned: number;
  showsAdded: number;
  episodesAdded: number;
  preservedManualEpisodes: number;
  backupPath?: string;
}

export interface ImportOptions {
  libraryNames?: string[];
  customOverridesPath?: string;
}

export const importSiloAnimeMappings = async (
  options?: ImportOptions,
): Promise<ImportSummary> => {
  const siloConfig = appConfig.silo;
  if (!siloConfig?.url || !siloConfig?.api_key) {
    throw new Error('Silo is not configured in config.toml (missing url or api_key).');
  }

  const filePath = TvdbOverridesIndex.getFilePath(options?.customOverridesPath);
  let currentOverrides: RawTvdbOverrides = {};
  let backupPath: string | undefined;

  if (existsSync(filePath)) {
    try {
      const content = readFileSync(filePath, 'utf-8');
      currentOverrides = JSON.parse(content) as RawTvdbOverrides;
    } catch (err) {
      logger.error(`[Importer] Failed reading existing overrides at ${filePath}:`, err);
      currentOverrides = {};
    }
  }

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

  const summary: ImportSummary = {
    librariesScanned: targetLibraries.map((l) => l.name),
    totalSeriesScanned: 0,
    totalEpisodesScanned: 0,
    totalMoviesScanned: 0,
    showsAdded: 0,
    episodesAdded: 0,
    preservedManualEpisodes: 0,
    backupPath,
  };

  await defaultAnimeResolver.initialize();

  for (const lib of targetLibraries) {
    logger.info(`[Importer] Scanning Silo anime library "${lib.name}"...`);
    const libType = (lib.type ?? '').toLowerCase();
    const scanSeriesAndEpisodes = libType !== 'movies' && libType !== 'movie';
    const scanMovies = libType !== 'series' && libType !== 'tv';

    const seriesList = scanSeriesAndEpisodes
      ? await defaultSiloClient.listLibraryItems(lib.id, 'series')
      : [];
    const episodesList = scanSeriesAndEpisodes
      ? await defaultSiloClient.listLibraryItems(lib.id, 'episode')
      : [];
    const moviesList = scanMovies
      ? await defaultSiloClient.listLibraryItems(lib.id, 'movie')
      : [];

    summary.totalSeriesScanned += seriesList.length;
    summary.totalEpisodesScanned += episodesList.length;
    summary.totalMoviesScanned += moviesList.length;

    const episodesBySeries = new Map<string, SiloAdminCatalogItem[]>();
    for (const ep of episodesList) {
      const sId = ep.series_id || '';
      if (!episodesBySeries.has(sId)) {
        episodesBySeries.set(sId, []);
      }
      episodesBySeries.get(sId)!.push(ep);
    }

    for (const series of seriesList) {
      const eps = episodesBySeries.get(series.content_id) ?? [];

      let tvdbId = series.tvdb_id || undefined;
      if (!tvdbId) {
        for (const ep of eps) {
          if (ep.tvdb_id) {
            tvdbId = ep.tvdb_id;
            break;
          }
        }
      }

      const tmdbId = series.tmdb_id || undefined;
      const showKey = tvdbId
        ? String(tvdbId).trim()
        : tmdbId
          ? `tmdb-${String(tmdbId).trim()}`
          : `silo-${String(series.content_id).trim()}`;

      let show = currentOverrides[showKey];
      if (!show) {
        show = {
          title: series.title,
          tmdbId,
          seasons: {},
        };
        currentOverrides[showKey] = show;
        summary.showsAdded++;
      } else {
        if (!show.title && series.title) show.title = series.title;
        if (!show.tmdbId && tmdbId) show.tmdbId = tmdbId;
        if (!show.seasons) show.seasons = {};
      }

      const seasons = show.seasons as Record<string, RawSeasonOverride>;

      for (const ep of eps) {
        const seasonNum = ep.season_number ?? 1;
        const epNum = ep.episode_number ?? 1;

        const seasonKey = String(seasonNum);
        const epKey = String(epNum);

        let season = seasons[seasonKey];
        if (!season) {
          season = { episodes: {} };
          seasons[seasonKey] = season;
        }
        if (!season.episodes) {
          season.episodes = {};
        }

        const existingEp = season.episodes[epKey];
        if (existingEp) {
          summary.preservedManualEpisodes++;
          if (!existingEp.name && ep.title) {
            existingEp.name = ep.title;
          }
        } else {
          const newEp: RawEpisodeOverride = {
            name: ep.title || `Episode ${epNum}`,
          };
          season.episodes[epKey] = newEp;
          summary.episodesAdded++;
        }
      }
    }

    for (const movie of moviesList) {
      const tvdbId = movie.tvdb_id || undefined;
      const tmdbId = movie.tmdb_id || undefined;
      const showKey = tvdbId
        ? String(tvdbId).trim()
        : tmdbId
          ? `tmdb-${String(tmdbId).trim()}`
          : `silo-${String(movie.content_id).trim()}`;

      let show = currentOverrides[showKey];
      if (!show) {
        show = {
          title: movie.title,
          tmdbId,
          seasons: {},
        };
        currentOverrides[showKey] = show;
        summary.showsAdded++;
      } else {
        if (!show.title && movie.title) show.title = movie.title;
        if (!show.tmdbId && tmdbId) show.tmdbId = tmdbId;
        if (!show.seasons) show.seasons = {};
      }

      const seasons = show.seasons as Record<string, RawSeasonOverride>;
      let season0 = seasons['0'];
      if (!season0) {
        season0 = { episodes: {} };
        seasons['0'] = season0;
      }
      if (!season0.episodes) {
        season0.episodes = {};
      }

      const existingEp = season0.episodes['1'];
      if (existingEp) {
        summary.preservedManualEpisodes++;
        if (!existingEp.name && movie.title) {
          existingEp.name = movie.title;
        }
      } else {
        season0.episodes['1'] = {
          name: movie.title || 'Movie',
        };
        summary.episodesAdded++;
      }
    }
  }

  if (existsSync(filePath)) {
    try {
      backupPath = filePath.replace(/\.json$/, `.backup.${Date.now()}.json`);
      copyFileSync(filePath, backupPath);
      summary.backupPath = backupPath;
      logger.info(`[Importer] Backed up existing overrides to ${backupPath}`);
    } catch (err) {
      logger.warn('[Importer] Failed creating backup of overrides file:', err);
    }
  }

  writeFileSync(filePath, JSON.stringify(currentOverrides, null, 2), 'utf-8');
  logger.info(
    `[Importer] Successfully saved merged overrides to ${filePath} (${summary.showsAdded} shows added, ${summary.episodesAdded} episodes added, ${summary.preservedManualEpisodes} manual mappings preserved)`,
  );

  try {
    await defaultAnimeResolver.initialize();
    logger.info('[Importer] Reloaded AnimeResolver indices with updated mapping overrides.');
  } catch (err) {
    logger.error('[Importer] Failed reloading AnimeResolver after import:', err);
  }

  return summary;
};
