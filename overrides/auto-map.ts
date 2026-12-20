import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { type AnimeResolver, defaultAnimeResolver } from '../anime/resolver';
import {
  TvdbOverridesIndex,
  type RawEpisodeOverride,
  type RawTvdbOverrides,
} from '../anime/tvdb-overrides';
import { logger } from '../shared/logger';
import { loadCatalog } from './catalog-store';
import type { CatalogData, CatalogEpisode, CatalogShow } from './catalog-types';

export interface AutoMappedOverrideDetail {
  tvdbId: string;
  title: string;
  season: number;
  episode: number;
  anilistId: number;
  anilistEpisode: number;
  inheritedFromEpisode: number;
}

export interface AutoMapSequentialSummary {
  mappedEpisodesCount: number;
  affectedShowsCount: number;
  affectedShowTitles: string[];
  details: AutoMappedOverrideDetail[];
}

export interface AutoMapSequentialOptions {
  customCatalogPath?: string;
  customOverridesPath?: string;
  catalog?: CatalogData;
  resolver?: AnimeResolver;
  targetTvdbId?: string;
}

const isCatalogEpisodeOnDisk = (ep?: CatalogEpisode): boolean => {
  if (!ep) return false;
  if (ep.exists !== undefined) return ep.exists;
  if (ep.locationType !== undefined) return ep.locationType !== 'Virtual';
  if (ep.path !== undefined) return Boolean(ep.path);
  return true;
};

const parseNumericAnilistId = (value: string | number | null | undefined): number | null => {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number') {
    return Number.isInteger(value) && value > 0 ? value : null;
  }
  const trimmed = String(value).trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const parsed = parseInt(trimmed, 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
};

const isEpisodeCoveredByOverride = (
  episodes: Record<string, RawEpisodeOverride>,
  episodeNumber: number,
): boolean => {
  if (episodes[String(episodeNumber)] !== undefined) {
    return true;
  }

  for (const key of Object.keys(episodes)) {
    if (!key.includes('-')) continue;
    const [startStr, endStr] = key.split('-').map((s) => s.trim());
    if (!startStr || !endStr) continue;
    const start = parseInt(startStr, 10);
    const end = parseInt(endStr, 10);
    if (
      Number.isInteger(start) &&
      Number.isInteger(end) &&
      episodeNumber >= start &&
      episodeNumber <= end
    ) {
      return true;
    }
  }

  return false;
};

const canUseOfficialResolver = (resolver?: AnimeResolver): resolver is AnimeResolver => {
  if (!resolver || typeof resolver.resolveOfficialEpisode !== 'function') {
    return false;
  }
  if (typeof resolver.isInitialized === 'function') {
    return resolver.isInitialized();
  }
  return true;
};

/**
 * Automatically assigns a season's AniList ID to newly synced sequential episodes
 * in numbered seasons (season >= 1, excluding specials and movies).
 *
 * Rules & Guardrails:
 * - Only operates on numbered seasons (seasonNumber >= 1) for non-movie shows.
 * - Only maps episodes that exist on disk (ignores Virtual future placeholders).
 * - Requires the immediately preceding episode (epNum - 1) to exist on disk in the
 *   same season and have a valid numeric AniList ID override (not skipped / null).
 * - Processes episodes in ascending order so multi-episode batch drops chain cleanly.
 * - Never overwrites existing overrides (including explicit null or skipAniList).
 * - Preserves sparse overrides: skips writing when upstream official mappings already
 *   provide the identical mapping or transition to a distinct AniList entry (e.g. Cour 2).
 * - Increments anilistEpisode sequentially from the preceding episode's anilistEpisode,
 *   preserving both 1:1 and offset/split-cour numbering.
 */
export const autoMapSequentialOverrides = (
  options: AutoMapSequentialOptions = {},
): AutoMapSequentialSummary => {
  const overridesPath = options.customOverridesPath || TvdbOverridesIndex.getFilePath();
  const summary: AutoMapSequentialSummary = {
    mappedEpisodesCount: 0,
    affectedShowsCount: 0,
    affectedShowTitles: [],
    details: [],
  };

  if (!existsSync(overridesPath)) {
    return summary;
  }

  let currentOverrides: RawTvdbOverrides = {};
  try {
    const raw = readFileSync(overridesPath, 'utf-8');
    currentOverrides = JSON.parse(raw) as RawTvdbOverrides;
  } catch (err) {
    logger.error(`[AutoMap] Failed reading overrides at ${overridesPath}:`, err);
    return summary;
  }

  const catalog = options.catalog || loadCatalog(options.customCatalogPath);
  if (!catalog || !catalog.shows || Object.keys(catalog.shows).length === 0) {
    return summary;
  }

  const resolver = options.resolver || defaultAnimeResolver;
  const checkOfficial = canUseOfficialResolver(resolver);

  const targetShow = options.targetTvdbId ? catalog.shows[options.targetTvdbId] : undefined;
  const showEntries: [string, CatalogShow][] = options.targetTvdbId
    ? targetShow
      ? [[options.targetTvdbId, targetShow]]
      : []
    : Object.entries(catalog.shows);

  const affectedShows = new Set<string>();
  const affectedTitles = new Set<string>();

  for (const [tvdbId, catShow] of showEntries) {
    if (catShow.isMovie) {
      continue;
    }

    const showOverride = currentOverrides[tvdbId];
    if (!showOverride || !showOverride.seasons) {
      continue;
    }

    const title = showOverride.title || catShow.title || `Show ${tvdbId}`;
    const effectiveTmdbId =
      showOverride.tmdbId ||
      catShow.tmdbId ||
      (tvdbId.startsWith('tmdb-') ? tvdbId.slice('tmdb-'.length) : undefined);

    for (const [sKey, catSeason] of Object.entries(catShow.seasons || {})) {
      const seasonNum = Number.isInteger(catSeason.seasonNumber)
        ? catSeason.seasonNumber
        : parseInt(sKey, 10);

      // Only numbered seasons (exclude Season 0 / specials)
      if (!Number.isInteger(seasonNum) || seasonNum <= 0) {
        continue;
      }

      const seasonOverride = showOverride.seasons[sKey] ?? showOverride.seasons[seasonNum];
      if (!seasonOverride) {
        continue;
      }

      // Season-level shorthand already applies automatically to all episodes in this season
      if (seasonOverride.anilistId !== undefined) {
        continue;
      }

      if (!seasonOverride.episodes) {
        continue;
      }

      const sortedEpisodes = Object.entries(catSeason.episodes || {})
        .map(([eKey, catEp]) => ({
          epNum: Number.isInteger(catEp.episodeNumber) ? catEp.episodeNumber : parseInt(eKey, 10),
          catEp,
        }))
        .filter(({ epNum }) => Number.isInteger(epNum) && epNum > 1)
        .sort((a, b) => a.epNum - b.epNum);

      for (const { epNum, catEp } of sortedEpisodes) {
        if (!isCatalogEpisodeOnDisk(catEp)) {
          continue;
        }

        // Never overwrite an existing episode override (numeric ID, null, skip, skipAniList, or range)
        if (isEpisodeCoveredByOverride(seasonOverride.episodes, epNum)) {
          continue;
        }

        const prevEpNum = epNum - 1;
        const prevEpKey = String(prevEpNum);

        // Preceding episode must exist on disk in the catalog
        const prevCatEp = catSeason.episodes?.[prevEpKey];
        if (!isCatalogEpisodeOnDisk(prevCatEp)) {
          continue;
        }

        const prevEpOverride = seasonOverride.episodes[prevEpKey];
        if (!prevEpOverride || prevEpOverride.skip || prevEpOverride.skipAniList) {
          continue;
        }

        const prevAnilistId = parseNumericAnilistId(prevEpOverride.anilistId);
        if (prevAnilistId === null) {
          continue;
        }

        const prevAnilistEpisode =
          typeof prevEpOverride.anilistEpisode === 'number' &&
          Number.isInteger(prevEpOverride.anilistEpisode)
            ? prevEpOverride.anilistEpisode
            : prevEpNum;
        const targetAnilistEpisode = prevAnilistEpisode + 1;

        if (checkOfficial) {
          const currOfficial = resolver.resolveOfficialEpisode(
            { tvdbId, tmdbId: effectiveTmdbId },
            seasonNum,
            epNum,
          );

          if (currOfficial?.anilist) {
            // Official mapping already matches identically -> keep overrides sparse
            if (
              currOfficial.anilist.mediaId === prevAnilistId &&
              currOfficial.anilist.episodeNumber === targetAnilistEpisode
            ) {
              continue;
            }

            // Only carry over a manual override across an official mapping if official still
            // maps this episode to the same mediaId that the user overrode on prevEpNum
            // (not when official transitions to a distinct AniList entry like Cour 2).
            const prevOfficial = resolver.resolveOfficialEpisode(
              { tvdbId, tmdbId: effectiveTmdbId },
              seasonNum,
              prevEpNum,
            );
            if (prevOfficial?.anilist?.mediaId !== currOfficial.anilist.mediaId) {
              continue;
            }
          }
        }

        seasonOverride.episodes[String(epNum)] = {
          ...(catEp.name ? { name: catEp.name } : {}),
          anilistId: prevAnilistId,
          anilistEpisode: targetAnilistEpisode,
        };

        summary.mappedEpisodesCount++;
        affectedShows.add(tvdbId);
        affectedTitles.add(title);
        summary.details.push({
          tvdbId,
          title,
          season: seasonNum,
          episode: epNum,
          anilistId: prevAnilistId,
          anilistEpisode: targetAnilistEpisode,
          inheritedFromEpisode: prevEpNum,
        });
      }
    }
  }

  summary.affectedShowsCount = affectedShows.size;
  summary.affectedShowTitles = Array.from(affectedTitles);

  if (summary.mappedEpisodesCount > 0) {
    try {
      writeFileSync(overridesPath, JSON.stringify(currentOverrides, null, 2), 'utf-8');
      logger.info(
        `[AutoMap] Auto-mapped ${summary.mappedEpisodesCount} sequential episode(s) across ${summary.affectedShowsCount} show(s).`,
      );
    } catch (err) {
      logger.error(`[AutoMap] Failed to save auto-mapped overrides to ${overridesPath}:`, err);
      return {
        mappedEpisodesCount: 0,
        affectedShowsCount: 0,
        affectedShowTitles: [],
        details: [],
      };
    }

    try {
      if (typeof resolver.setTvdbOverrides === 'function') {
        resolver.setTvdbOverrides(TvdbOverridesIndex.parse(currentOverrides));
      }
    } catch (err) {
      logger.warn('[AutoMap] Could not update in-memory resolver immediately:', err);
    }
  }

  return summary;
};
