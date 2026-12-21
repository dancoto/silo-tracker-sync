export interface SiloWebhookEnvelope extends Record<string, any> {
  event_id?: string;
  event_name?: string;
  sent_at?: string;
  payload?: Record<string, any>;
  /** Built-in Silo Notification / Server Channel webhook fields */
  event?: string;
  delivery_id?: string;
  test?: boolean;
}

export interface SiloPlaybackSession {
  session_id: string;
  user_id: string;
  username: string;
  profile_id: string;
  profile_name?: string;
  content_id?: string;
  media_title: string;
  media_type: string;
  series_name?: string;
  episode_name?: string;
  season_number?: number | null;
  episode_number?: number | null;
  position_seconds?: number;
  is_paused?: boolean;
}

export interface SiloPlaybackHistoryEntry {
  session_id: string;
  user_id: string;
  username: string;
  profile_id: string;
  profile_name?: string;
  media_item_id: string;
  media_title: string;
  media_type: string;
  watched_seconds?: number;
  duration_seconds?: number | null;
  completed?: boolean;
  series_title?: string;
  season_number?: number | null;
  episode_number?: number | null;
  end_reason?: string | null;
}

export interface SiloSessionEventPayload {
  session_id?: string;
  seq?: number;
  at?: string;
  state?: string;
  end_reason?: string;
  session?: SiloPlaybackSession | null;
  history?: SiloPlaybackHistoryEntry | null;
}

export interface SiloLibraryChangedPayload {
  library_id: string | number;
  reason?: string;
  new?: number;
  updated?: number;
  missing?: number;
  matched_files?: number;
  retried_items?: number;
}

export interface SiloContentAddedItem {
  kind: string;
  libraryId?: string;
  itemId?: string;
  seriesId?: string;
  title?: string;
}

export interface SiloItemChangedPayload {
  library_id: string;
  content_id: string;
  change?: string;
}

export interface SiloLibrary {
  id: string;
  name: string;
  type: string;
  enabled: boolean;
}

export interface SiloAdminCatalogItemVersion {
  file_id: string;
  library_id: string;
  file_path?: string;
  container?: string;
}

export interface SiloAdminCatalogItem {
  content_id: string;
  type: 'movie' | 'series' | 'episode' | string;
  title: string;
  year?: number;
  status?: string;
  imdb_id?: string;
  tmdb_id?: string;
  tvdb_id?: string;
  series_id?: string;
  series_title?: string;
  season_number?: number | null;
  episode_number?: number | null;
  library_ids: string[];
  versions?: SiloAdminCatalogItemVersion[];
}

export interface SiloAdminUser {
  id: string;
  username: string;
  role?: string;
  enabled?: boolean;
}

export interface SiloAdminProfile {
  id: string;
  name: string;
  is_primary?: boolean;
  is_child?: boolean;
  sync_id?: string | null;
}

export interface SiloProfileInfo {
  key: string;
  userId: string;
  username: string;
  profileId: string;
  profileName: string;
  displayName: string;
  isPrimary: boolean;
}

export interface NormalizedPlaybackEvent {
  eventId?: string;
  eventName?: string;
  notificationType: string;
  /** Canonical Silo profile key (`${userId}:${profileId}`) or fallback username. */
  userKey: string;
  /** Login username from Silo (used for display and legacy fallback lookups). */
  username: string;
  userId?: string;
  profileId?: string;
  profileName?: string;
  displayUser?: string;
  itemType: 'Episode' | 'Movie' | 'Series' | 'Season' | 'Other';
  itemId?: string;
  name: string;
  seriesName?: string;
  seriesId?: string;
  seasonNumber?: number;
  episodeNumber?: number;
  episodeNumberEnd?: number;
  year?: number;
  libraryId?: string;
  libraryName?: string;
  change?: string;
  libraryChanges?: {
    reason?: string;
    newCount: number;
    updatedCount: number;
    missingCount: number;
    matchedFiles: number;
    retriedItems: number;
  };
  contentItems?: SiloContentAddedItem[];
  watchedSeconds: number;
  durationSeconds: number;
  progressPercentage: number;
  isCompleted: boolean;
  providerIds: {
    tvdb?: string;
    tmdb?: string;
    imdb?: string;
    anilist?: string;
    [key: string]: string | undefined;
  };
  seriesProviderIds: {
    tvdb?: string;
    tmdb?: string;
    imdb?: string;
    anilist?: string;
    [key: string]: string | undefined;
  };
}
