import type { AniBridgeEntry, AniBridgeSpan, AnimeSeasonSegment, EpisodeKind } from './models';
import { pair, rangeLength, readAllRanges, readTarget } from './range';
import { resolveSeasonSegments } from './segments';

export interface MovieClaim {
  animeId: string;
  episodeNumber: number;
  kind: EpisodeKind;
}

export interface AniListTargetMapping {
  anilistMediaId: number;
  mapping: Record<string, string>;
}

export class AniBridgeIndex {
  public readonly entriesByTvdb: Map<string, AniBridgeEntry[]> = new Map();
  public readonly entriesByTmdb: Map<string, AniBridgeEntry[]> = new Map();
  public readonly entriesByAnimeId: Map<string, AniBridgeEntry> = new Map();
  public readonly anilistByAnimeScope: Map<string, AniListTargetMapping[]> = new Map();
  public readonly anilistByTvdbSeason: Map<string, AniListTargetMapping[]> = new Map();
  public readonly anilistByTmdbSeason: Map<string, AniListTargetMapping[]> = new Map();
  public readonly anilistMoviesByKey: Map<string, { mediaId: number; episodeNumber: number }> =
    new Map();
  public readonly moviesByKey: Map<string, MovieClaim> = new Map();
  public readonly tvdbToTmdbShow: Map<string, string> = new Map();
  public readonly tmdbToTvdbShow: Map<string, string> = new Map();

  private readonly placements: Map<string, AnimeSeasonSegment[]> = new Map();

  public static parse(jsonStringOrObject: string | Record<string, any>): AniBridgeIndex {
    const rawData =
      typeof jsonStringOrObject === 'string'
        ? (JSON.parse(jsonStringOrObject) as Record<string, any>)
        : jsonStringOrObject;

    const index = new AniBridgeIndex();

    for (const [key, targets] of Object.entries(rawData)) {
      if (!targets || typeof targets !== 'object') continue;

      if (key.startsWith('anidb:')) {
        // Format: anidb:<animeId>:<scope> where scope is R, S, or O
        const parts = key.split(':');
        if (parts.length < 3) continue;

        const animeId = parts[1]!;
        const scopeLetter = parts[2]!;
        const kind: EpisodeKind =
          scopeLetter === 'S' ? 'special' : scopeLetter === 'O' ? 'other' : 'regular';

        index.processEntryTargets(animeId, kind, targets);
      } else if (key.startsWith('tvdb_show:')) {
        index.processShowNode(key, targets, index.anilistByTvdbSeason);
      } else if (key.startsWith('tmdb_show:')) {
        index.processShowNode(key, targets, index.anilistByTmdbSeason);
      } else if (
        key.startsWith('tvdb_movie:') ||
        key.startsWith('tmdb_movie:') ||
        key.startsWith('imdb_movie:')
      ) {
        index.processMovieNode(key, targets);
      }
    }

    return index;
  }

  private processEntryTargets(
    animeId: string,
    kind: EpisodeKind,
    targets: Record<string, any>,
  ): void {
    const spansByTvdb = new Map<string, AniBridgeSpan[]>();
    const spansByTmdb = new Map<string, AniBridgeSpan[]>();

    for (const [descriptor, mapping] of Object.entries(targets)) {
      if (typeof mapping !== 'object' || mapping === null) continue;

      // Handle movies: tmdb_movie:<id>, imdb_movie:<id>, tvdb_movie:<id>
      if (
        descriptor.startsWith('tmdb_movie:') ||
        descriptor.startsWith('imdb_movie:') ||
        descriptor.startsWith('tvdb_movie:')
      ) {
        this.processMovieTarget(animeId, kind, descriptor, mapping);
        continue;
      }

      // Handle shows: tvdb_show:<id>:s<season>, tmdb_show:<id>:s<season>
      if (descriptor.startsWith('tvdb_show:')) {
        this.processShowTarget(kind, descriptor, mapping, spansByTvdb);
      } else if (descriptor.startsWith('tmdb_show:')) {
        this.processShowTarget(kind, descriptor, mapping, spansByTmdb);
      } else if (descriptor.startsWith('anilist:')) {
        const id = parseInt(descriptor.slice('anilist:'.length), 10);
        if (Number.isInteger(id)) {
          const scopeLetter = kind === 'special' ? 'S' : kind === 'other' ? 'O' : 'R';
          const scopeKey = `${animeId}:${scopeLetter}`;
          let list = this.anilistByAnimeScope.get(scopeKey);
          if (!list) {
            list = [];
            this.anilistByAnimeScope.set(scopeKey, list);
          }
          list.push({ anilistMediaId: id, mapping });
        }
      }
    }

    // Register entries by TVDB
    let primaryTvdbKey: string | undefined;
    for (const [seriesKey, spans] of spansByTvdb.entries()) {
      primaryTvdbKey ??= seriesKey;
      const entry: AniBridgeEntry = {
        animeId,
        seriesKey,
        spans,
      };

      this.entriesByAnimeId.set(animeId, entry);

      let seriesList = this.entriesByTvdb.get(seriesKey);
      if (!seriesList) {
        seriesList = [];
        this.entriesByTvdb.set(seriesKey, seriesList);
      }
      seriesList.push(entry);
    }

    // Register entries by TMDB (works for both TVDB+TMDB and TMDB-only shows)
    for (const [tmdbId, spans] of spansByTmdb.entries()) {
      const entry: AniBridgeEntry = {
        animeId,
        seriesKey: `tmdb:${tmdbId}`,
        spans,
      };

      if (!this.entriesByAnimeId.has(animeId)) {
        this.entriesByAnimeId.set(animeId, entry);
      }

      let tmdbList = this.entriesByTmdb.get(tmdbId);
      if (!tmdbList) {
        tmdbList = [];
        this.entriesByTmdb.set(tmdbId, tmdbList);
      }
      tmdbList.push(entry);

      if (primaryTvdbKey) {
        this.tvdbToTmdbShow.set(primaryTvdbKey, tmdbId);
        this.tmdbToTvdbShow.set(tmdbId, primaryTvdbKey);
      }
    }
  }

  private processMovieTarget(
    animeId: string,
    kind: EpisodeKind,
    descriptor: string,
    mapping: Record<string, any>,
  ): void {
    const colonIndex = descriptor.indexOf(':');
    const prefix = descriptor.slice(0, colonIndex);
    const rawId = descriptor.slice(colonIndex + 1).trim();

    let movieKey: string | null = null;
    if (prefix === 'tmdb_movie') {
      movieKey = `tmdb:${rawId}`;
    } else if (prefix === 'imdb_movie') {
      movieKey = `imdb:${rawId.toLowerCase()}`;
    } else if (prefix === 'tvdb_movie') {
      movieKey = `tvdb:${rawId}`;
    }

    if (!movieKey) return;

    // Mapping maps AniDB episode to 1, e.g. { "1": "1" } or { "3": "1" }
    for (const [inEntryEpStr] of Object.entries(mapping)) {
      const epNum = parseInt(inEntryEpStr, 10);
      if (Number.isInteger(epNum)) {
        this.moviesByKey.set(movieKey, {
          animeId,
          episodeNumber: epNum,
          kind,
        });
        break;
      }
    }
  }

  private processShowTarget(
    kind: EpisodeKind,
    descriptor: string,
    mapping: Record<string, any>,
    spansByShow: Map<string, AniBridgeSpan[]>,
  ): void {
    // Descriptor: tvdb_show:<showId>:s<season> or tmdb_show:<showId>:s<season>
    const parts = descriptor.split(':');
    if (parts.length < 3) return;

    const showId = parts[1]!;
    const seasonStr = parts[2]!;
    if (!seasonStr.startsWith('s')) return;

    const season = parseInt(seasonStr.slice(1), 10);
    if (!Number.isInteger(season)) return;

    let spans = spansByShow.get(showId);
    if (!spans) {
      spans = [];
      spansByShow.set(showId, spans);
    }

    for (const [inEntryRaw, inSeasonRaw] of Object.entries(mapping)) {
      if (typeof inSeasonRaw !== 'string') continue;

      const inEntryRanges = readAllRanges(inEntryRaw);
      const targetParsed = readTarget(inSeasonRaw);

      if (!inEntryRanges || !targetParsed) continue;

      const paired = pair(inEntryRanges, targetParsed.ranges, targetParsed.ratio);
      for (const [inEntry, inSeason] of paired) {
        spans.push({
          season,
          inEntry,
          inSeason,
          kind,
        });
      }
    }
  }

  private processShowNode(
    key: string,
    targets: Record<string, any>,
    targetMap: Map<string, AniListTargetMapping[]>,
  ): void {
    // Format: tvdb_show:<showId>:s<season> or tmdb_show:<showId>:s<season>
    const parts = key.split(':');
    if (parts.length < 3) return;

    const showId = parts[1]!;
    const seasonStr = parts[2]!;
    if (!seasonStr.startsWith('s')) return;

    const season = parseInt(seasonStr.slice(1), 10);
    if (!Number.isInteger(season)) return;

    const seasonKey = `${showId}:${season}`;

    for (const [descriptor, mapping] of Object.entries(targets)) {
      if (typeof mapping !== 'object' || mapping === null) continue;

      if (descriptor.startsWith('anilist:')) {
        const id = parseInt(descriptor.slice('anilist:'.length), 10);
        if (Number.isInteger(id)) {
          let list = targetMap.get(seasonKey);
          if (!list) {
            list = [];
            targetMap.set(seasonKey, list);
          }
          list.push({ anilistMediaId: id, mapping });
        }
      }
    }
  }

  private processMovieNode(descriptor: string, targets: Record<string, any>): void {
    const colonIndex = descriptor.indexOf(':');
    const prefix = descriptor.slice(0, colonIndex);
    const rawId = descriptor.slice(colonIndex + 1).trim();

    let movieKey: string | null = null;
    if (prefix === 'tmdb_movie') {
      movieKey = `tmdb:${rawId}`;
    } else if (prefix === 'imdb_movie') {
      movieKey = `imdb:${rawId.toLowerCase()}`;
    } else if (prefix === 'tvdb_movie') {
      movieKey = `tvdb:${rawId}`;
    }

    if (!movieKey) return;

    for (const [targetDesc, mapping] of Object.entries(targets)) {
      if (typeof mapping !== 'object' || mapping === null) continue;
      if (targetDesc.startsWith('anilist:')) {
        const id = parseInt(targetDesc.slice('anilist:'.length), 10);
        if (Number.isInteger(id)) {
          for (const [, targetEpVal] of Object.entries(mapping)) {
            const epNum = parseInt(String(targetEpVal), 10);
            this.anilistMoviesByKey.set(movieKey, {
              mediaId: id,
              episodeNumber: Number.isInteger(epNum) ? epNum : 1,
            });
            break;
          }
        }
      }
    }
  }

  public getEntriesForShow(seriesKey: string): AniBridgeEntry[] | null {
    return this.entriesByTvdb.get(seriesKey) ?? null;
  }

  public getEntriesForTmdbShow(tmdbId: string): AniBridgeEntry[] | null {
    const list = this.entriesByTmdb.get(tmdbId);
    if (list) return list;

    const tvdbId = this.tmdbToTvdbShow.get(tmdbId);
    return tvdbId ? this.getEntriesForShow(tvdbId) : null;
  }

  public getEntriesForAnimeId(animeId: string): AniBridgeEntry[] | null {
    const entry = this.entriesByAnimeId.get(animeId);
    if (!entry) return null;
    return this.getEntriesForShow(entry.seriesKey);
  }

  public placeSeason(siblings: AniBridgeEntry[], seasonNumber: number): AnimeSeasonSegment[] {
    if (seasonNumber < 1 || siblings.length === 0) {
      return [];
    }

    const seriesKey = siblings[0]!.seriesKey;
    const memoKey = `${seriesKey}/${seasonNumber}`;
    const cached = this.placements.get(memoKey);
    if (cached) {
      return cached;
    }

    const claimsByKind = new Map<EpisodeKind, AnimeSeasonSegment[]>();

    for (const entry of siblings) {
      for (const span of entry.spans) {
        if (span.season !== seasonNumber) continue;

        const epCount = rangeLength(span.inSeason) ?? 0;
        const segment: AnimeSeasonSegment = {
          animeId: entry.animeId,
          firstEpisodeNumber: span.inSeason.start,
          episodeCount: epCount,
          firstEpisodeInEntry: span.inEntry.start,
          kind: span.kind,
        };

        let list = claimsByKind.get(span.kind);
        if (!list) {
          list = [];
          claimsByKind.set(span.kind, list);
        }
        list.push(segment);
      }
    }

    const placed = resolveSeasonSegments(claimsByKind);
    this.placements.set(memoKey, placed);
    return placed;
  }

  public placeSpecial(
    siblings: AniBridgeEntry[],
    episodeNumber: number,
  ): { animeId: string; episodeNumber: number; kind: EpisodeKind } | null {
    let holder: AniBridgeEntry | null = null;
    let narrowest: AniBridgeSpan | null = null;

    for (const entry of siblings) {
      for (const span of entry.spans) {
        if (span.season !== 0) continue;
        if (episodeNumber < span.inSeason.start) continue;
        if (span.inSeason.end !== null && episodeNumber > span.inSeason.end) continue;

        const number = span.inEntry.start + (episodeNumber - span.inSeason.start);
        if (span.inEntry.end !== null && number > span.inEntry.end) {
          continue;
        }

        const spanSeasonLen = rangeLength(span.inSeason) ?? Number.MAX_SAFE_INTEGER;
        const narrowestLen = narrowest
          ? (rangeLength(narrowest.inSeason) ?? Number.MAX_SAFE_INTEGER)
          : Number.MAX_SAFE_INTEGER;

        if (narrowest === null || spanSeasonLen < narrowestLen) {
          holder = entry;
          narrowest = span;
        }
      }
    }

    if (!holder || !narrowest) {
      return null;
    }

    const resolvedEpisode = narrowest.inEntry.start + (episodeNumber - narrowest.inSeason.start);

    return {
      animeId: holder.animeId,
      episodeNumber: resolvedEpisode,
      kind: narrowest.kind,
    };
  }

  public resolveMovie(tmdbId?: string, imdbId?: string, tvdbId?: string): MovieClaim | null {
    if (tmdbId) {
      const match = this.moviesByKey.get(`tmdb:${tmdbId}`);
      if (match) return match;
    }
    if (imdbId) {
      const match = this.moviesByKey.get(`imdb:${imdbId.toLowerCase()}`);
      if (match) return match;
    }
    if (tvdbId) {
      const match = this.moviesByKey.get(`tvdb:${tvdbId}`);
      if (match) return match;
    }
    return null;
  }

  public resolveAniList(
    animeId: string,
    kind: EpisodeKind,
    episodeNumber: number,
  ): { mediaId: number; episodeNumber: number } | null {
    const scopeLetter = kind === 'special' ? 'S' : kind === 'other' ? 'O' : 'R';
    const targets = this.anilistByAnimeScope.get(`${animeId}:${scopeLetter}`);
    if (!targets) {
      return null;
    }

    for (const target of targets) {
      for (const [sourceKey, targetVal] of Object.entries(target.mapping)) {
        const sourceRanges = readAllRanges(sourceKey);
        const targetDesc = readTarget(String(targetVal));
        if (!sourceRanges || !targetDesc) continue;

        const pairs = pair(sourceRanges, targetDesc.ranges, targetDesc.ratio);
        for (const [src, tgt] of pairs) {
          const last = src.end ?? Number.MAX_SAFE_INTEGER;
          if (episodeNumber >= src.start && episodeNumber <= last) {
            const offset = episodeNumber - src.start;
            return {
              mediaId: target.anilistMediaId,
              episodeNumber: tgt.start + offset,
            };
          }
        }
      }
    }

    return null;
  }

  public resolveAniListFromTvdb(
    tvdbId: string,
    seasonNumber: number,
    episodeNumber: number,
  ): { mediaId: number; episodeNumber: number } | null {
    return this.resolveAniListFromSeasonMap(
      this.anilistByTvdbSeason,
      tvdbId,
      seasonNumber,
      episodeNumber,
    );
  }

  public resolveAniListFromTmdb(
    tmdbId: string,
    seasonNumber: number,
    episodeNumber: number,
  ): { mediaId: number; episodeNumber: number } | null {
    return this.resolveAniListFromSeasonMap(
      this.anilistByTmdbSeason,
      tmdbId,
      seasonNumber,
      episodeNumber,
    );
  }

  private resolveAniListFromSeasonMap(
    seasonMap: Map<string, AniListTargetMapping[]>,
    showId: string,
    seasonNumber: number,
    episodeNumber: number,
  ): { mediaId: number; episodeNumber: number } | null {
    const seasonKey = `${showId}:${seasonNumber}`;
    const targets = seasonMap.get(seasonKey);
    if (!targets) {
      return null;
    }

    for (const target of targets) {
      for (const [sourceKey, targetVal] of Object.entries(target.mapping)) {
        const sourceRanges = readAllRanges(sourceKey);
        const targetDesc = readTarget(String(targetVal));
        if (!sourceRanges || !targetDesc) continue;

        const pairs = pair(sourceRanges, targetDesc.ranges, targetDesc.ratio);
        for (const [src, tgt] of pairs) {
          const last = src.end ?? Number.MAX_SAFE_INTEGER;
          if (episodeNumber >= src.start && episodeNumber <= last) {
            const offset = episodeNumber - src.start;
            return {
              mediaId: target.anilistMediaId,
              episodeNumber: tgt.start + offset,
            };
          }
        }
      }
    }

    return null;
  }

  public resolveAniListMovie(
    tmdbId?: string,
    imdbId?: string,
    tvdbId?: string,
  ): { mediaId: number; episodeNumber: number } | null {
    if (tmdbId) {
      const match = this.anilistMoviesByKey.get(`tmdb:${tmdbId}`);
      if (match) return match;
    }
    if (imdbId) {
      const match = this.anilistMoviesByKey.get(`imdb:${imdbId.toLowerCase()}`);
      if (match) return match;
    }
    if (tvdbId) {
      const match = this.anilistMoviesByKey.get(`tvdb:${tvdbId}`);
      if (match) return match;
    }
    return null;
  }
}
