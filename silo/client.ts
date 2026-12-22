import { appConfig } from '../shared/config';
import { logger } from '../shared/logger';
import type {
  SiloAdminCatalogItem,
  SiloAdminProfile,
  SiloAdminUser,
  SiloLibrary,
  SiloProfileInfo,
} from './models';
import {
  formatProfileDisplayName,
  formatProfileKey,
  isAnimeLibrary,
  isExcludedLibrary,
  isPrivateAnimeLibrary,
} from './normalizer';

interface SiloCollection<T> {
  items: T[];
  page?: {
    next_cursor?: string;
    has_more?: boolean;
  };
}

const LIBRARIES_TTL_MS = 5 * 60 * 1000;
const PROFILES_TTL_MS = 2 * 60 * 1000;
const ITEM_CACHE_TTL_MS = 10 * 60 * 1000;
const ITEM_CACHE_MAX_ENTRIES = 1000;
const MAX_CONTENT_IDS_BATCH = 200;
const MAX_RATE_LIMIT_RETRIES = 6;
const MAX_RETRY_WAIT_MS = 65_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;

class TtlCache<V> {
  private store = new Map<string, { value: V; expiresAt: number }>();

  constructor(
    private ttlMs: number,
    private maxEntries: number,
  ) {}

  public get(key: string): V | undefined {
    const entry = this.store.get(key);
    if (!entry) return undefined;
    if (Date.now() >= entry.expiresAt) {
      this.store.delete(key);
      return undefined;
    }
    return entry.value;
  }

  public set(key: string, value: V): void {
    const now = Date.now();
    if (this.store.size >= this.maxEntries && !this.store.has(key)) {
      for (const [k, v] of this.store) {
        if (now >= v.expiresAt) this.store.delete(k);
      }
      if (this.store.size >= this.maxEntries) {
        const oldestKey = this.store.keys().next().value;
        if (oldestKey !== undefined) this.store.delete(oldestKey);
      }
    }
    this.store.set(key, { value, expiresAt: now + this.ttlMs });
  }

  public clear(): void {
    this.store.clear();
  }
}

export interface SiloClientOptions {
  sleep?: (ms: number) => Promise<void>;
  maxRateLimitRetries?: number;
  requestTimeoutMs?: number;
  itemCacheTtlMs?: number;
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

const parseRetryAfterMs = (headers: Headers, attempt: number): number => {
  const retryAfter = headers.get('Retry-After')?.trim();
  if (retryAfter) {
    const seconds = Number(retryAfter);
    if (Number.isFinite(seconds) && seconds >= 0) {
      return Math.min(Math.max(Math.ceil(seconds * 1000) + 100, 250), MAX_RETRY_WAIT_MS);
    }
    const retryDateMs = Date.parse(retryAfter);
    if (!Number.isNaN(retryDateMs)) {
      const diff = retryDateMs - Date.now();
      return Math.min(Math.max(diff + 100, 250), MAX_RETRY_WAIT_MS);
    }
  }

  const resetRaw = headers.get('X-RateLimit-Reset')?.trim();
  if (resetRaw) {
    const resetEpochSec = Number(resetRaw);
    if (Number.isFinite(resetEpochSec) && resetEpochSec > 0) {
      const diff = resetEpochSec * 1000 - Date.now();
      if (diff > 0) {
        return Math.min(diff + 150, MAX_RETRY_WAIT_MS);
      }
    }
  }

  return Math.min(1000 * 2 ** attempt, MAX_RETRY_WAIT_MS);
};

export class SiloClient {
  private itemCache: TtlCache<SiloAdminCatalogItem>;
  private seriesProviderCache: TtlCache<Record<string, string>>;
  private libraryNameCache: TtlCache<string>;
  private librariesCache: { fetchedAt: number; items: SiloLibrary[] } | null = null;
  private profilesCache: { fetchedAt: number; items: SiloProfileInfo[] } | null = null;
  private ownerPrimaryProfileId: string | null | undefined = undefined;
  private filePathsSupported: boolean | null = null;
  private sleepFn: (ms: number) => Promise<void>;
  private maxRetries: number;
  private requestTimeoutMs: number;
  private nextAllowedAt = 0;

  constructor(options?: SiloClientOptions) {
    const ttlMs = options?.itemCacheTtlMs ?? ITEM_CACHE_TTL_MS;
    this.itemCache = new TtlCache<SiloAdminCatalogItem>(ttlMs, ITEM_CACHE_MAX_ENTRIES);
    this.seriesProviderCache = new TtlCache<Record<string, string>>(ttlMs, ITEM_CACHE_MAX_ENTRIES);
    this.libraryNameCache = new TtlCache<string>(ttlMs, ITEM_CACHE_MAX_ENTRIES);
    this.sleepFn = options?.sleep ?? defaultSleep;
    this.maxRetries = options?.maxRateLimitRetries ?? MAX_RATE_LIMIT_RETRIES;
    this.requestTimeoutMs = options?.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  }

  private getConfig(): { url: string; apiKey: string } | null {
    const cfg = appConfig?.silo;
    if (!cfg?.url || !cfg?.api_key) {
      return null;
    }
    return {
      url: cfg.url.replace(/\/+$/, ''),
      apiKey: cfg.api_key,
    };
  }

  private buildHeaders(apiKey: string, profileId?: string): Headers {
    const headers = new Headers();
    headers.set('Authorization', `Bearer ${apiKey}`);
    headers.set('Accept', 'application/json');
    if (profileId) {
      headers.set('X-Profile-Id', profileId);
    }
    return headers;
  }

  private updatePacingFromHeaders(headers: Headers): void {
    const remainingRaw = headers.get('X-RateLimit-Remaining')?.trim();
    const resetRaw = headers.get('X-RateLimit-Reset')?.trim();
    if (!remainingRaw || !resetRaw) return;

    const remaining = Number(remainingRaw);
    const resetEpochSec = Number(resetRaw);
    if (!Number.isFinite(remaining) || !Number.isFinite(resetEpochSec)) return;

    // Proactively pause until the window resets when almost out of budget
    if (remaining <= 1) {
      const targetAt = resetEpochSec * 1000 + 150;
      if (targetAt > this.nextAllowedAt && targetAt - Date.now() <= MAX_RETRY_WAIT_MS) {
        this.nextAllowedAt = targetAt;
      }
    }
  }

  private async fetchSilo(url: string, apiKey: string, profileId?: string): Promise<Response> {
    let lastResponse: Response | null = null;

    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      const waitBeforeMs = this.nextAllowedAt - Date.now();
      if (waitBeforeMs > 0) {
        logger.debug(`[Silo] Rate-limit window nearly exhausted; pausing ${waitBeforeMs}ms...`);
        await this.sleepFn(waitBeforeMs);
      }

      const response = await fetch(url, {
        method: 'GET',
        headers: this.buildHeaders(apiKey, profileId),
        signal: AbortSignal.timeout(this.requestTimeoutMs),
      });

      if (response.status !== 429) {
        this.updatePacingFromHeaders(response.headers);
        return response;
      }

      lastResponse = response;
      if (attempt === this.maxRetries) {
        break;
      }

      const delayMs = parseRetryAfterMs(response.headers, attempt);
      this.nextAllowedAt = Math.max(this.nextAllowedAt, Date.now() + delayMs);
      logger.warn(
        `[Silo] HTTP 429 rate limited on ${url}; waiting ${(delayMs / 1000).toFixed(1)}s before retry (${attempt + 1}/${this.maxRetries})...`,
      );
      await this.sleepFn(delayMs);
    }

    return lastResponse!;
  }

  public async getLibraries(options?: { forceRefresh?: boolean }): Promise<SiloLibrary[]> {
    if (
      !options?.forceRefresh &&
      this.librariesCache &&
      Date.now() - this.librariesCache.fetchedAt < LIBRARIES_TTL_MS
    ) {
      return this.librariesCache.items;
    }

    const cfg = this.getConfig();
    if (!cfg) return [];

    try {
      const response = await this.fetchSilo(`${cfg.url}/api/v2/libraries`, cfg.apiKey);
      if (!response.ok) {
        logger.warn(`[Silo] GET /api/v2/libraries returned HTTP ${response.status}`);
        return this.librariesCache?.items ?? [];
      }
      const data = (await response.json()) as SiloCollection<SiloLibrary> | SiloLibrary[];
      const items = Array.isArray(data) ? data : (data.items ?? []);
      this.librariesCache = { fetchedAt: Date.now(), items };
      return items;
    } catch (error) {
      logger.error('[Silo] Error fetching libraries:', error);
      return this.librariesCache?.items ?? [];
    }
  }

  public async getLibraryNameById(
    libraryId?: string,
    options?: { forceRefresh?: boolean },
  ): Promise<string | null> {
    if (!libraryId) return null;
    const libraries = await this.getLibraries(options);
    const match = libraries.find((lib) => String(lib.id) === String(libraryId));
    return match?.name ?? null;
  }

  public async pickBestLibraryName(libraryIds?: string[]): Promise<string | null> {
    if (!libraryIds || libraryIds.length === 0) return null;
    const libraries = await this.getLibraries();
    const matched = libraryIds
      .map((id) => libraries.find((l) => String(l.id) === String(id)))
      .filter((l): l is SiloLibrary => Boolean(l));

    if (matched.length === 0) return null;

    // Prefer private anime libraries first so private items are never accidentally sent to Simkl
    const privateAnime = matched.find((l) => isPrivateAnimeLibrary(l.name));
    if (privateAnime) return privateAnime.name;

    const anime = matched.find((l) => isAnimeLibrary(l.name));
    if (anime) return anime.name;

    const nonExcluded = matched.find((l) => !isExcludedLibrary(l.name));
    if (nonExcluded) return nonExcluded.name;

    return matched[0]!.name;
  }

  private async shouldIncludeFilePaths(cfg: { url: string; apiKey: string }): Promise<boolean> {
    if (this.filePathsSupported !== null) {
      return this.filePathsSupported;
    }

    try {
      const response = await this.fetchSilo(`${cfg.url}/api/v2/admin/catalog/capabilities`, cfg.apiKey);
      if (response.ok) {
        const data = (await response.json()) as { item_file_paths?: boolean };
        this.filePathsSupported = Boolean(data.item_file_paths);
        if (!this.filePathsSupported) {
          logger.info(
            '[Silo] Admin catalog capabilities reports item_file_paths=false; syncing without file paths. Use an unscoped admin API key or grant admin:catalog:paths to include file paths.',
          );
        }
        return this.filePathsSupported;
      }
      // Only cache negative capability on definitive 401/403/404; retry after transient 5xx
      if (response.status === 401 || response.status === 403 || response.status === 404) {
        this.filePathsSupported = false;
      }
      return false;
    } catch (error) {
      logger.debug('[Silo] Could not query admin catalog capabilities (will retry later):', error);
      return false;
    }
  }

  public async getAdminCatalogItemsByIds(contentIds: string[]): Promise<SiloAdminCatalogItem[]> {
    const cfg = this.getConfig();
    if (!cfg || contentIds.length === 0) return [];

    let includePaths = await this.shouldIncludeFilePaths(cfg);
    const results: SiloAdminCatalogItem[] = [];
    for (let i = 0; i < contentIds.length; i += MAX_CONTENT_IDS_BATCH) {
      const batch = contentIds.slice(i, i + MAX_CONTENT_IDS_BATCH);
      const buildBatchUrl = (withPaths: boolean): string => {
        const url = new URL(`${cfg.url}/api/v2/admin/catalog/items`);
        for (const id of batch) {
          url.searchParams.append('content_ids', id);
        }
        url.searchParams.set('limit', String(MAX_CONTENT_IDS_BATCH));
        if (withPaths) {
          url.searchParams.set('include_file_paths', 'true');
        }
        return url.toString();
      };

      try {
        let response = await this.fetchSilo(buildBatchUrl(includePaths), cfg.apiKey);
        if (response.status === 403 && includePaths) {
          logger.warn(
            '[Silo] API key lacks admin:catalog:paths scope for include_file_paths=true; retrying without file paths.',
          );
          this.filePathsSupported = false;
          includePaths = false;
          response = await this.fetchSilo(buildBatchUrl(false), cfg.apiKey);
        }
        if (!response.ok) {
          logger.warn(
            `[Silo] GET /api/v2/admin/catalog/items returned HTTP ${response.status} for ${batch.length} content_id(s)`,
          );
          continue;
        }
        const data = (await response.json()) as SiloCollection<SiloAdminCatalogItem>;
        for (const item of data.items ?? []) {
          this.itemCache.set(item.content_id, item);
          const providerIds = this.extractProviderIds(item);
          if (Object.keys(providerIds).length > 0) {
            this.seriesProviderCache.set(item.content_id, providerIds);
          }
          results.push(item);
        }
      } catch (error) {
        logger.error('[Silo] Error querying admin catalog items by ID:', error);
      }
    }
    return results;
  }

  private async getOwnerPrimaryProfileId(cfg: {
    url: string;
    apiKey: string;
  }): Promise<string | null> {
    if (this.ownerPrimaryProfileId !== undefined) {
      return this.ownerPrimaryProfileId;
    }

    try {
      const response = await this.fetchSilo(`${cfg.url}/api/v2/profiles`, cfg.apiKey);
      if (response.ok) {
        const data = (await response.json()) as SiloCollection<SiloAdminProfile> | SiloAdminProfile[];
        const list = Array.isArray(data) ? data : (data.items ?? []);
        const primary = list.find((p) => p.is_primary) ?? list[0];
        this.ownerPrimaryProfileId = primary?.id ? String(primary.id) : null;
        return this.ownerPrimaryProfileId;
      }
      if (response.status === 401 || response.status === 403 || response.status === 404) {
        this.ownerPrimaryProfileId = null;
      }
      return null;
    } catch (error) {
      logger.debug('[Silo] Could not resolve owner primary profile (will retry later):', error);
      return null;
    }
  }

  /**
   * Fetches all playable episodes for a single series directly via
   * /api/v2/catalog/series/{id}/seasons + /seasons/{num}/episodes and enriches
   * them with admin catalog metadata (file paths, TVDB IDs) in one batch.
   * Returns null if viewer-scoped series endpoints are unavailable for this key/library,
   * allowing callers to fall back to scanning library episodes.
   */
  public async getSeriesEpisodesTargeted(
    seriesId: string,
    libraryId?: string,
  ): Promise<{ episodes: SiloAdminCatalogItem[]; seasonNames: Map<number, string> } | null> {
    const cfg = this.getConfig();
    if (!cfg || !seriesId) return null;

    const profileId = await this.getOwnerPrimaryProfileId(cfg);
    if (!profileId) return null;

    try {
      const seasonsUrl = new URL(
        `${cfg.url}/api/v2/catalog/series/${encodeURIComponent(seriesId)}/seasons`,
      );
      seasonsUrl.searchParams.set('include_artwork', 'false');
      if (libraryId) {
        seasonsUrl.searchParams.set('library_id', String(libraryId));
      }

      const seasonsRes = await this.fetchSilo(seasonsUrl.toString(), cfg.apiKey, profileId);
      if (!seasonsRes.ok) {
        return null;
      }

      const seasonsData = (await seasonsRes.json()) as SiloCollection<{
        season_number: number;
        title?: string;
      }>;
      const seasons = seasonsData.items ?? [];
      const seasonNames = new Map<number, string>();
      const rawEpisodes: Array<{
        content_id: string;
        season_number: number;
        episode_number: number;
        title?: string;
      }> = [];

      for (const season of seasons) {
        if (season.title) {
          seasonNames.set(season.season_number, season.title);
        }
        const epUrl = new URL(
          `${cfg.url}/api/v2/catalog/series/${encodeURIComponent(seriesId)}/seasons/${season.season_number}/episodes`,
        );
        if (libraryId) {
          epUrl.searchParams.set('library_id', String(libraryId));
        }

        const epRes = await this.fetchSilo(epUrl.toString(), cfg.apiKey, profileId);
        if (!epRes.ok) {
          return null;
        }
        const epData = (await epRes.json()) as SiloCollection<{
          content_id: string;
          season_number: number;
          episode_number: number;
          title?: string;
          spanned_episodes?: Array<{
            content_id: string;
            episode_number: number;
            title?: string;
          }>;
        }>;
        for (const ep of epData.items ?? []) {
          rawEpisodes.push({
            content_id: ep.content_id,
            season_number: ep.season_number,
            episode_number: ep.episode_number,
            title: ep.title,
          });
          // Expand multi-episode files (e.g. S01E01-E02) so spanned episodes remain in the catalog
          for (const spanned of ep.spanned_episodes ?? []) {
            if (!spanned?.content_id) continue;
            rawEpisodes.push({
              content_id: spanned.content_id,
              season_number: ep.season_number,
              episode_number: spanned.episode_number,
              title: spanned.title,
            });
          }
        }
      }

      if (rawEpisodes.length === 0) {
        return { episodes: [], seasonNames };
      }

      // Enrich exact episode content_ids in one admin batch for file_path, tvdb_id, versions
      const uniqueContentIds = Array.from(new Set(rawEpisodes.map((e) => e.content_id)));
      const enriched = await this.getAdminCatalogItemsByIds(uniqueContentIds);
      const enrichedById = new Map(enriched.map((it) => [it.content_id, it]));

      const episodes: SiloAdminCatalogItem[] = rawEpisodes.map((ep) => {
        const adminItem = enrichedById.get(ep.content_id);
        if (adminItem) return adminItem;
        return {
          content_id: ep.content_id,
          type: 'episode',
          title: ep.title || `Episode ${ep.episode_number}`,
          series_id: seriesId,
          season_number: ep.season_number,
          episode_number: ep.episode_number,
          library_ids: libraryId ? [libraryId] : [],
        };
      });

      return { episodes, seasonNames };
    } catch (error) {
      logger.debug(`[Silo] Targeted series episode fetch failed for ${seriesId}:`, error);
      return null;
    }
  }

  public async getCatalogItem(
    contentId?: string,
    options?: { forceRefresh?: boolean },
  ): Promise<SiloAdminCatalogItem | null> {
    if (!contentId) return null;

    if (!options?.forceRefresh) {
      const cached = this.itemCache.get(contentId);
      if (cached) return cached;
    }

    const items = await this.getAdminCatalogItemsByIds([contentId]);
    return items.find((it) => it.content_id === contentId) ?? items[0] ?? null;
  }

  public async listLibraryItems(
    libraryId: string,
    type: 'movie' | 'series' | 'episode',
    options?: { addedAfter?: string },
  ): Promise<SiloAdminCatalogItem[]> {
    const cfg = this.getConfig();
    if (!cfg) {
      throw new Error('Silo is not configured in config.toml (missing url or api_key).');
    }

    // Series have empty versions; only request file paths for episodes and movies
    let includePaths = type !== 'series' ? await this.shouldIncludeFilePaths(cfg) : false;

    const allItems: SiloAdminCatalogItem[] = [];
    let cursor: string | undefined;
    const seenCursors = new Set<string>();

    while (true) {
      const buildPageUrl = (withPaths: boolean): string => {
        const url = new URL(`${cfg.url}/api/v2/admin/catalog/items`);
        url.searchParams.set('library_id', String(libraryId));
        url.searchParams.set('type', type);
        url.searchParams.set('limit', '200');
        if (options?.addedAfter) {
          url.searchParams.set('added_after', options.addedAfter);
        }
        if (withPaths) {
          url.searchParams.set('include_file_paths', 'true');
        }
        if (cursor) {
          url.searchParams.set('cursor', cursor);
        }
        return url.toString();
      };

      let response = await this.fetchSilo(buildPageUrl(includePaths), cfg.apiKey);
      if (response.status === 403 && includePaths) {
        logger.warn(
          '[Silo] API key lacks admin:catalog:paths scope for include_file_paths=true; retrying without file paths.',
        );
        this.filePathsSupported = false;
        includePaths = false;
        response = await this.fetchSilo(buildPageUrl(false), cfg.apiKey);
      }
      if (!response.ok) {
        throw new Error(
          `Failed to list Silo ${type} items for library ${libraryId}: HTTP ${response.status}`,
        );
      }

      const data = (await response.json()) as SiloCollection<SiloAdminCatalogItem>;
      const items = data.items ?? [];
      for (const item of items) {
        allItems.push(item);
      }

      const nextCursor = data.page?.next_cursor;
      if (!data.page?.has_more || !nextCursor || seenCursors.has(nextCursor)) {
        break;
      }
      seenCursors.add(nextCursor);
      cursor = nextCursor;
    }

    return allItems;
  }

  public extractProviderIds(item: SiloAdminCatalogItem): Record<string, string> {
    const ids: Record<string, string> = {};
    if (item.tvdb_id) ids.tvdb = String(item.tvdb_id).trim();
    if (item.tmdb_id) ids.tmdb = String(item.tmdb_id).trim();
    if (item.imdb_id) ids.imdb = String(item.imdb_id).trim();
    return ids;
  }

  public async getSeriesProviderIds(
    contentId?: string,
    options?: { forceRefresh?: boolean },
  ): Promise<Record<string, string> | null> {
    if (!contentId) return null;

    if (!options?.forceRefresh) {
      const cached = this.seriesProviderCache.get(contentId);
      if (cached) return cached;
    }

    const item = await this.getCatalogItem(contentId, options);
    if (!item) return null;

    const ids = this.extractProviderIds(item);
    if (Object.keys(ids).length > 0) {
      this.seriesProviderCache.set(contentId, ids);
      return ids;
    }
    return null;
  }

  public async getLibraryName(itemId?: string): Promise<string | null> {
    if (!itemId) return null;

    const cached = this.libraryNameCache.get(itemId);
    if (cached) return cached;

    const item = await this.getCatalogItem(itemId);
    if (!item) return null;

    const libraryName = await this.pickBestLibraryName(item.library_ids);
    if (libraryName) {
      this.libraryNameCache.set(itemId, libraryName);
    }
    return libraryName;
  }

  public async getProfiles(options?: { forceRefresh?: boolean }): Promise<SiloProfileInfo[]> {
    if (
      !options?.forceRefresh &&
      this.profilesCache &&
      Date.now() - this.profilesCache.fetchedAt < PROFILES_TTL_MS
    ) {
      return this.profilesCache.items;
    }

    const cfg = this.getConfig();
    if (!cfg) return [];

    try {
      const users: SiloAdminUser[] = [];
      let cursor: string | undefined;
      const seenCursors = new Set<string>();

      while (true) {
        const url = new URL(`${cfg.url}/api/v2/admin/users`);
        url.searchParams.set('limit', '200');
        if (cursor) url.searchParams.set('cursor', cursor);

        const response = await this.fetchSilo(url.toString(), cfg.apiKey);
        if (!response.ok) {
          logger.warn(`[Silo] GET /api/v2/admin/users returned HTTP ${response.status}`);
          return this.profilesCache?.items ?? [];
        }

        const data = (await response.json()) as SiloCollection<SiloAdminUser>;
        for (const u of data.items ?? []) {
          if (u.enabled !== false) {
            users.push(u);
          }
        }

        const nextCursor = data.page?.next_cursor;
        if (!data.page?.has_more || !nextCursor || seenCursors.has(nextCursor)) {
          break;
        }
        seenCursors.add(nextCursor);
        cursor = nextCursor;
      }

      const profiles: SiloProfileInfo[] = [];

      await Promise.all(
        users.map(async (user) => {
          try {
            const profRes = await this.fetchSilo(
              `${cfg.url}/api/v2/admin/users/${encodeURIComponent(user.id)}/profiles`,
              cfg.apiKey,
            );
            if (!profRes.ok) {
              profiles.push({
                key: user.username,
                userId: String(user.id),
                username: user.username,
                profileId: '',
                profileName: '',
                displayName: user.username,
                isPrimary: true,
              });
              return;
            }
            const profData = (await profRes.json()) as SiloCollection<SiloAdminProfile>;
            const list = profData.items ?? [];
            if (list.length === 0) {
              profiles.push({
                key: user.username,
                userId: String(user.id),
                username: user.username,
                profileId: '',
                profileName: '',
                displayName: user.username,
                isPrimary: true,
              });
              return;
            }

            for (const p of list) {
              const key = formatProfileKey(user.id, p.id, user.username);
              profiles.push({
                key,
                userId: String(user.id),
                username: user.username,
                profileId: String(p.id),
                profileName: p.name,
                displayName: formatProfileDisplayName(user.username, p.name, list.length),
                isPrimary: Boolean(p.is_primary),
              });
            }
          } catch (err) {
            logger.warn(`[Silo] Failed fetching profiles for user ${user.username}:`, err);
            profiles.push({
              key: user.username,
              userId: String(user.id),
              username: user.username,
              profileId: '',
              profileName: '',
              displayName: user.username,
              isPrimary: true,
            });
          }
        }),
      );

      // Stable ordering: username asc, primary profile first, then profile name asc
      profiles.sort((a, b) => {
        const userCmp = a.username.localeCompare(b.username);
        if (userCmp !== 0) return userCmp;
        if (a.isPrimary !== b.isPrimary) return a.isPrimary ? -1 : 1;
        return a.profileName.localeCompare(b.profileName);
      });

      this.profilesCache = { fetchedAt: Date.now(), items: profiles };
      return profiles;
    } catch (error) {
      logger.error('[Silo] Error querying Silo users/profiles:', error);
      return this.profilesCache?.items ?? [];
    }
  }

  public setCachedItem(item: SiloAdminCatalogItem): void {
    this.itemCache.set(item.content_id, item);
  }

  public setCachedSeries(seriesId: string, providerIds: Record<string, string>): void {
    this.seriesProviderCache.set(seriesId, providerIds);
  }

  public setCachedLibrary(itemId: string, libraryName: string): void {
    this.libraryNameCache.set(itemId, libraryName);
  }

  public clearCache(): void {
    this.itemCache.clear();
    this.seriesProviderCache.clear();
    this.libraryNameCache.clear();
    this.librariesCache = null;
    this.profilesCache = null;
    this.ownerPrimaryProfileId = undefined;
    this.filePathsSupported = null;
    this.nextAllowedAt = 0;
  }
}

export const defaultSiloClient = new SiloClient();
