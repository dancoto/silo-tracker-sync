import { appConfig } from '../shared/config';
import type {
  NormalizedPlaybackEvent,
  SiloContentAddedItem,
  SiloItemChangedPayload,
  SiloLibraryChangedPayload,
  SiloSessionEventPayload,
  SiloWebhookEnvelope,
} from './models';

export const DEFAULT_EXCLUDED_LIBRARIES: string[] = [];
export const DEFAULT_ANIME_LIBRARIES = ['Anime', 'Anime Movies'];

export const isExcludedLibrary = (
  libraryName?: string | null,
  excludedList?: string[],
): boolean => {
  if (!libraryName) return false;
  const list = excludedList ?? appConfig?.silo?.excluded_libraries ?? DEFAULT_EXCLUDED_LIBRARIES;
  const normalized = libraryName.toLowerCase().trim();
  return list.some((item) => normalized === item.toLowerCase().trim());
};

export const isPrivateAnimeLibrary = (
  libraryName?: string | null,
  privateList?: string[],
): boolean => {
  if (!libraryName) return false;
  const list = privateList ?? appConfig?.silo?.private_anime_libraries ?? [];
  const normalized = libraryName.toLowerCase().trim();
  return list.some(
    (item) =>
      normalized === item.toLowerCase().trim() || normalized.includes(item.toLowerCase().trim()),
  );
};

export const isAnimeLibrary = (
  libraryName?: string | null,
  options?: {
    animeLibraries?: string[];
    privateAnimeLibraries?: string[];
    excludedLibraries?: string[];
  },
): boolean => {
  if (!libraryName) return false;
  if (isExcludedLibrary(libraryName, options?.excludedLibraries)) return false;
  if (isPrivateAnimeLibrary(libraryName, options?.privateAnimeLibraries)) return true;

  const animeList = options?.animeLibraries ?? appConfig?.silo?.anime_libraries;

  if (animeList && animeList.length > 0) {
    const normalized = libraryName.toLowerCase().trim();
    return animeList.some(
      (item) =>
        normalized === item.toLowerCase().trim() || normalized.includes(item.toLowerCase().trim()),
    );
  }

  return libraryName.toLowerCase().includes('anime');
};

/**
 * Silo profile IDs can repeat across accounts (see Silo SDK docs/events.md),
 * so the canonical profile key combines user_id and profile_id.
 */
export const formatProfileKey = (
  userId?: string | null,
  profileId?: string | null,
  username?: string | null,
): string => {
  const uid = (userId ?? '').trim();
  const pid = (profileId ?? '').trim();
  if (uid && pid) {
    return `${uid}:${pid}`;
  }
  if (pid) {
    return pid;
  }
  return (username ?? '').trim();
};

export const formatProfileDisplayName = (
  username?: string | null,
  profileName?: string | null,
  profileCount?: number,
): string => {
  const u = (username ?? '').trim();
  const p = (profileName ?? '').trim();
  if (!u) return p;
  if (!p) return u;
  if ((profileCount === undefined || profileCount <= 1) && p.toLowerCase() === u.toLowerCase()) {
    return u;
  }
  if (p.toLowerCase() === u.toLowerCase()) {
    return u;
  }
  return `${u} (${p})`;
};

const EVENT_DEDUP_TTL_MS = 10 * 60 * 1000; // 10 minutes
const EVENT_DEDUP_MAX_ENTRIES = 2000;
const processedEvents = new Map<string, number>();

export const markEventProcessed = (eventId?: string): boolean => {
  const id = (eventId ?? '').trim();
  if (!id) return false;

  const now = Date.now();
  const existing = processedEvents.get(id);
  if (existing !== undefined && now - existing < EVENT_DEDUP_TTL_MS) {
    return true; // duplicate
  }

  if (processedEvents.size >= EVENT_DEDUP_MAX_ENTRIES) {
    for (const [k, ts] of processedEvents) {
      if (now - ts >= EVENT_DEDUP_TTL_MS) {
        processedEvents.delete(k);
      }
    }
    if (processedEvents.size >= EVENT_DEDUP_MAX_ENTRIES) {
      const oldestKey = processedEvents.keys().next().value;
      if (oldestKey) processedEvents.delete(oldestKey);
    }
  }

  processedEvents.set(id, now);
  return false;
};

export const clearProcessedEvents = (): void => {
  processedEvents.clear();
};

const parseMediaType = (rawType?: string | null): 'Episode' | 'Movie' | 'Series' | 'Season' | 'Other' => {
  const lower = (rawType ?? '').toLowerCase().trim();
  if (lower === 'episode') return 'Episode';
  if (lower === 'movie') return 'Movie';
  if (lower === 'series') return 'Series';
  if (lower === 'season') return 'Season';
  return 'Other';
};

export const normalizeSiloWebhook = (envelope: SiloWebhookEnvelope): NormalizedPlaybackEvent => {
  const rawEventId = envelope.event_id ?? envelope.delivery_id;
  const eventId =
    rawEventId !== undefined && rawEventId !== null ? String(rawEventId).trim() : undefined;
  const rawEventName =
    typeof envelope.event_name === 'string' && envelope.event_name.trim()
      ? envelope.event_name.trim()
      : typeof envelope.event === 'string' && envelope.event.trim()
        ? envelope.event.trim()
        : '';
  const eventName = rawEventName;
  const payload = (envelope.payload && typeof envelope.payload === 'object' ? envelope.payload : {}) as Record<
    string,
    any
  >;

  const base: NormalizedPlaybackEvent = {
    eventId: eventId || undefined,
    eventName,
    notificationType: eventName || 'Unknown',
    userKey: '',
    username: '',
    itemType: 'Other',
    name: '',
    watchedSeconds: 0,
    durationSeconds: 0,
    progressPercentage: 0,
    isCompleted: false,
    providerIds: {},
    seriesProviderIds: {},
  };

  if (eventName === 'plugin.test' || envelope.test === true) {
    return {
      ...base,
      notificationType: 'Test',
    };
  }

  if (eventName === 'session.started') {
    const data = payload as SiloSessionEventPayload;
    const session = data.session;
    const userId = session?.user_id ? String(session.user_id) : undefined;
    const profileId = session?.profile_id ? String(session.profile_id) : undefined;
    const username = session?.username ?? '';
    const profileName = session?.profile_name || undefined;

    // On session.started for a TV episode, Silo sets media_type="series",
    // media_title=<series>, series_name=<series>, episode_name=<episode>,
    // content_id=<episode content_id>.
    const isEpisode =
      parseMediaType(session?.media_type) === 'Episode' ||
      Boolean(session?.episode_name) ||
      session?.season_number !== undefined && session?.season_number !== null ||
      session?.episode_number !== undefined && session?.episode_number !== null;

    const itemType = isEpisode ? 'Episode' : parseMediaType(session?.media_type);
    const seriesName = isEpisode
      ? session?.series_name || session?.media_title || undefined
      : undefined;
    const name = isEpisode
      ? session?.episode_name || session?.media_title || ''
      : session?.media_title || '';

    return {
      ...base,
      notificationType: 'PlaybackStart',
      userKey: formatProfileKey(userId, profileId, username),
      username,
      userId,
      profileId,
      profileName,
      displayUser: formatProfileDisplayName(username, profileName),
      itemType,
      itemId: session?.content_id || undefined,
      name,
      seriesName,
      seasonNumber:
        session?.season_number !== undefined && session?.season_number !== null
          ? Number(session.season_number)
          : undefined,
      episodeNumber:
        session?.episode_number !== undefined && session?.episode_number !== null
          ? Number(session.episode_number)
          : undefined,
      watchedSeconds: Number(session?.position_seconds ?? 0),
    };
  }

  if (eventName === 'session.stopped') {
    const data = payload as SiloSessionEventPayload;
    const history = data.history;
    const userId = history?.user_id ? String(history.user_id) : undefined;
    const profileId = history?.profile_id ? String(history.profile_id) : undefined;
    const username = history?.username ?? '';
    const profileName = history?.profile_name || undefined;

    const itemType = parseMediaType(history?.media_type);
    const watchedSeconds = Number(history?.watched_seconds ?? 0);
    const durationSeconds = Number(history?.duration_seconds ?? 0);

    let progressPercentage = 0;
    if (durationSeconds > 0 && watchedSeconds > 0) {
      progressPercentage = (watchedSeconds / durationSeconds) * 100;
    } else if (history?.completed === true) {
      progressPercentage = 100;
    }

    const isCompleted = history?.completed === true || progressPercentage >= 80;

    return {
      ...base,
      notificationType: 'PlaybackStop',
      userKey: formatProfileKey(userId, profileId, username),
      username,
      userId,
      profileId,
      profileName,
      displayUser: formatProfileDisplayName(username, profileName),
      itemType,
      itemId: history?.media_item_id || undefined,
      name: history?.media_title ?? '',
      seriesName: history?.series_title || undefined,
      seasonNumber:
        history?.season_number !== undefined && history?.season_number !== null
          ? Number(history.season_number)
          : undefined,
      episodeNumber:
        history?.episode_number !== undefined && history?.episode_number !== null
          ? Number(history.episode_number)
          : undefined,
      watchedSeconds,
      durationSeconds,
      progressPercentage,
      isCompleted,
    };
  }

  if (eventName === 'catalog.item.changed') {
    const data = payload as SiloItemChangedPayload;
    return {
      ...base,
      notificationType: 'ItemAdded',
      itemId: data.content_id || undefined,
      libraryId: data.library_id ? String(data.library_id) : undefined,
      change: data.change || undefined,
    };
  }

  if (eventName === 'catalog.library.changed') {
    const data = payload as SiloLibraryChangedPayload;
    return {
      ...base,
      notificationType: 'LibraryChanged',
      libraryId:
        data.library_id !== undefined && data.library_id !== null
          ? String(data.library_id)
          : undefined,
      libraryChanges: {
        reason: data.reason,
        newCount: Number(data.new ?? 0),
        updatedCount: Number(data.updated ?? 0),
        missingCount: Number(data.missing ?? 0),
        matchedFiles: Number(data.matched_files ?? 0),
        retriedItems: Number(data.retried_items ?? 0),
      },
    };
  }

  if (eventName === 'scan.completed') {
    const result = (payload.result && typeof payload.result === 'object' ? payload.result : {}) as Record<
      string,
      any
    >;
    return {
      ...base,
      notificationType: 'LibraryChanged',
      libraryId:
        payload.library_id !== undefined && payload.library_id !== null
          ? String(payload.library_id)
          : undefined,
      libraryChanges: {
        reason: typeof payload.trigger === 'string' ? payload.trigger : 'scan',
        newCount: Number(result.new ?? 0),
        updatedCount: Number(result.updated ?? 0),
        missingCount: Number(result.missing ?? 0),
        matchedFiles: Number(result.matched_files ?? 0),
        retriedItems: 0,
      },
    };
  }

  // Silo built-in Server Channel generic webhook (Admin -> Notifications -> Server Channels)
  if (eventName === 'content.added') {
    const rawItems = Array.isArray(envelope.items)
      ? envelope.items
      : Array.isArray(payload.items)
        ? payload.items
        : [];
    const contentItems: SiloContentAddedItem[] = [];
    for (const row of rawItems) {
      if (!row || typeof row !== 'object') continue;
      const libraryId =
        row.library_id !== undefined && row.library_id !== null && Number(row.library_id) !== 0
          ? String(row.library_id)
          : undefined;
      const seriesId = typeof row.series_id === 'string' && row.series_id.trim() ? row.series_id.trim() : undefined;
      const itemId = typeof row.item_id === 'string' && row.item_id.trim() ? row.item_id.trim() : undefined;
      if (!seriesId && !itemId) continue;
      contentItems.push({
        kind: typeof row.kind === 'string' ? row.kind : seriesId ? 'episode' : 'movie',
        libraryId,
        seriesId,
        itemId,
        title:
          (typeof row.series_title === 'string' && row.series_title.trim()) ||
          (typeof row.title === 'string' && row.title.trim()) ||
          undefined,
      });
    }
    return {
      ...base,
      notificationType: 'ContentAdded',
      name: contentItems.length === 1 ? (contentItems[0]?.title ?? 'content.added') : `${contentItems.length} item(s)`,
      libraryId: contentItems[0]?.libraryId,
      contentItems,
    };
  }

  // Silo built-in Profile Notification generic webhook (or plugin notification.created)
  if (eventName === 'notification.created') {
    const body = Object.keys(payload).length > 0 ? payload : envelope;
    const rawLib = body.library_id;
    const libraryId =
      rawLib !== undefined && rawLib !== null && String(rawLib).trim() !== '' && Number(rawLib) !== 0
        ? String(rawLib)
        : undefined;
    const seriesId =
      (typeof body.series?.id === 'string' && body.series.id.trim()) ||
      (typeof body.series_id === 'string' && body.series_id.trim()) ||
      undefined;
    const episodeId =
      (typeof body.episode?.id === 'string' && body.episode.id.trim()) ||
      (typeof body.episode_id === 'string' && body.episode_id.trim()) ||
      undefined;
    const title =
      (typeof body.series?.title === 'string' && body.series.title.trim()) ||
      (typeof body.series_title === 'string' && body.series_title.trim()) ||
      undefined;

    if (seriesId || episodeId) {
      return {
        ...base,
        notificationType: 'ContentAdded',
        name: title ?? seriesId ?? episodeId ?? 'notification.created',
        libraryId,
        contentItems: [
          {
            kind: episodeId ? 'episode' : 'series',
            libraryId,
            seriesId,
            itemId: episodeId,
            title,
          },
        ],
      };
    }
  }

  return base;
};
