import { getAniListUserToken } from './anilist/auth';
import {
  defaultSiloClient,
  isAnimeLibrary,
  isExcludedLibrary,
  isPrivateAnimeLibrary,
  markEventProcessed,
  normalizeSiloWebhook,
  type NormalizedPlaybackEvent,
  type SiloWebhookEnvelope,
} from './silo';
import { enqueueLibrarySync, enqueueSeriesSync } from './overrides/series-debouncer';
import { appConfig } from './shared/config';
import { logger } from './shared/logger';
import { getOrRefreshUserToken } from './simkl/auth';
import { checkAnimeMissingMappings } from './webhook/alerts';
import { checkIfAnimeFallback, processAnimeScrobble } from './webhook/anime-pipeline';
import { processStandardScrobble } from './webhook/standard-pipeline';

export {
  checkAnimeMissingMappings,
  clearNotificationCooldowns,
  notifiedAnimeCooldown,
} from './webhook/alerts';

const resolveCandidateUserKeys = (event: NormalizedPlaybackEvent): string[] => {
  const candidates = [event.userKey, event.profileId, event.username]
    .map((v) => (v ?? '').trim())
    .filter(Boolean);
  return Array.from(new Set(candidates));
};

const resolveSimklToken = async (
  event: NormalizedPlaybackEvent,
): Promise<{ token: string | null; key: string }> => {
  const candidates = resolveCandidateUserKeys(event);
  for (const key of candidates) {
    if (appConfig.simkl.users?.[key]) {
      try {
        const token = await getOrRefreshUserToken(key);
        if (token) return { token, key };
      } catch (err) {
        logger.warn(`Failed to retrieve Simkl token for "${key}":`, err);
      }
    }
  }
  // Fallback: invoke getOrRefreshUserToken on primary candidate in case tokens were injected
  const primary = candidates[0] ?? '';
  if (primary) {
    try {
      const token = await getOrRefreshUserToken(primary);
      if (token) return { token, key: primary };
    } catch (err) {
      logger.warn(`Failed to retrieve Simkl token for "${primary}":`, err);
    }
  }
  return { token: null, key: primary };
};

const resolveAniListToken = (
  event: NormalizedPlaybackEvent,
): { token: string | null; key: string } => {
  const candidates = resolveCandidateUserKeys(event);
  for (const key of candidates) {
    if (appConfig.anilist?.users?.[key]) {
      try {
        const token = getAniListUserToken(key);
        if (token) return { token, key };
      } catch (err) {
        logger.warn(`Failed to retrieve AniList token for "${key}":`, err);
      }
    }
  }
  const primary = candidates[0] ?? '';
  if (primary) {
    try {
      const token = getAniListUserToken(primary);
      if (token) return { token, key: primary };
    } catch (err) {
      logger.warn(`Failed to retrieve AniList token for "${primary}":`, err);
    }
  }
  return { token: null, key: primary };
};

const enrichEventFromSilo = async (event: NormalizedPlaybackEvent): Promise<void> => {
  const forceRefresh = event.notificationType === 'ItemAdded';

  if (event.libraryId && !event.libraryName) {
    event.libraryName = (await defaultSiloClient.getLibraryNameById(event.libraryId)) ?? undefined;
  }

  if (!event.itemId) {
    return;
  }

  const item = await defaultSiloClient.getCatalogItem(event.itemId, { forceRefresh });
  if (item) {
    const itemTypeLower = (item.type ?? '').toLowerCase();
    if (itemTypeLower === 'episode') event.itemType = 'Episode';
    else if (itemTypeLower === 'movie') event.itemType = 'Movie';
    else if (itemTypeLower === 'series') event.itemType = 'Series';

    if (!event.name && item.title) event.name = item.title;
    if (!event.year && item.year) event.year = item.year;
    if (!event.seriesId && item.series_id) event.seriesId = item.series_id;
    if (!event.seriesName && item.series_title) event.seriesName = item.series_title;
    if (event.seasonNumber === undefined && item.season_number !== undefined && item.season_number !== null) {
      event.seasonNumber = item.season_number;
    }
    if (event.episodeNumber === undefined && item.episode_number !== undefined && item.episode_number !== null) {
      event.episodeNumber = item.episode_number;
    }

    const itemIds = defaultSiloClient.extractProviderIds(item);
    event.providerIds = { ...itemIds, ...event.providerIds };

    if (event.itemType === 'Series') {
      event.seriesProviderIds = { ...itemIds, ...event.seriesProviderIds };
    }

    if (!event.libraryName && item.library_ids?.length) {
      event.libraryName =
        (await defaultSiloClient.pickBestLibraryName(item.library_ids)) ?? undefined;
    }
  }

  // Resolve parent series metadata & provider IDs for episodes
  if (event.itemType === 'Episode' && event.seriesId) {
    const seriesItem = await defaultSiloClient.getCatalogItem(event.seriesId, { forceRefresh });
    if (seriesItem) {
      if (!event.seriesName && seriesItem.title) {
        event.seriesName = seriesItem.title;
      }
      const seriesIds = defaultSiloClient.extractProviderIds(seriesItem);
      event.seriesProviderIds = { ...seriesIds, ...event.seriesProviderIds };

      if (!event.libraryName && seriesItem.library_ids?.length) {
        event.libraryName =
          (await defaultSiloClient.pickBestLibraryName(seriesItem.library_ids)) ?? undefined;
      }
    } else if (!event.seriesProviderIds.tvdb && !event.seriesProviderIds.tmdb) {
      const fetched = await defaultSiloClient.getSeriesProviderIds(event.seriesId, { forceRefresh });
      if (fetched) {
        event.seriesProviderIds = { ...event.seriesProviderIds, ...fetched };
      }
    }
  }

  if (!event.libraryName) {
    event.libraryName =
      (await defaultSiloClient.getLibraryName(event.seriesId ?? event.itemId)) ?? undefined;
  }
};

export const handleWebhook = async (
  rawPayload: SiloWebhookEnvelope,
  options?: { debounceMs?: number; customCatalogPath?: string; customOverridesPath?: string },
) => {
  const event = normalizeSiloWebhook(rawPayload);

  if (event.notificationType === 'Test') {
    logger.debug('[Webhook] Received plugin.test event.');
    return;
  }

  // Deduplicate at-least-once deliveries from Silo's durable outbox
  if (markEventProcessed(event.eventId)) {
    logger.debug(
      `[Webhook] Skipping duplicate event "${event.eventName}" (event_id: ${event.eventId}).`,
    );
    return;
  }

  logger.info(
    `[Webhook] Received "${event.eventName || event.notificationType}" for profile "${event.displayUser || event.userKey || 'system'}": ${event.seriesName ? `${event.seriesName} - ` : ''}${event.name || event.itemId || event.libraryId || 'event'} (Progress: ${Math.round(event.progressPercentage)}%)`,
  );
  logger.debug('[Webhook] Raw envelope:', JSON.stringify(rawPayload, null, 2));

  // 1. Handle catalog.library.changed (Silo's primary notification when scans add/update/remove items)
  if (event.notificationType === 'LibraryChanged') {
    const libraryName = await defaultSiloClient.getLibraryNameById(event.libraryId);
    if (!libraryName) {
      logger.debug(
        `[Webhook] catalog.library.changed for unknown library_id "${event.libraryId}". Skipping.`,
      );
      return;
    }
    if (isExcludedLibrary(libraryName)) {
      logger.debug(`[Webhook] Library "${libraryName}" is excluded. Skipping library sync.`);
      return;
    }
    if (!isAnimeLibrary(libraryName)) {
      logger.debug(`[Webhook] Library "${libraryName}" is not an anime library. Skipping.`);
      return;
    }

    const changes = event.libraryChanges;
    if (
      changes &&
      changes.newCount === 0 &&
      changes.updatedCount === 0 &&
      changes.missingCount === 0 &&
      changes.matchedFiles === 0 &&
      changes.retriedItems === 0
    ) {
      logger.debug(
        `[Webhook] catalog.library.changed for "${libraryName}" reported 0 additions/updates/missing/matched. Skipping.`,
      );
      return;
    }

    logger.info(
      `[Webhook] catalog.library.changed for anime library "${libraryName}" (new=${changes?.newCount ?? 0}, updated=${changes?.updatedCount ?? 0}, missing=${changes?.missingCount ?? 0}, matched=${changes?.matchedFiles ?? 0}). Queuing debounced library sync...`,
    );
    enqueueLibrarySync({
      libraryId: event.libraryId,
      libraryName,
      hasDeletions: (changes?.missingCount ?? 0) > 0,
      debounceMs: options?.debounceMs,
      customCatalogPath: options?.customCatalogPath,
      customOverridesPath: options?.customOverridesPath,
    });
    return;
  }

  // 1b. Handle Silo built-in Server Channel content.added / notification.created webhooks
  if (event.notificationType === 'ContentAdded') {
    const items = event.contentItems ?? [];
    if (items.length === 0) {
      logger.debug(`[Webhook] ${event.eventName || 'ContentAdded'} contained no catalog items. Skipping.`);
      return;
    }

    const seenTargets = new Set<string>();
    for (const item of items) {
      const targetContentId = item.seriesId || item.itemId;
      if (!targetContentId || seenTargets.has(targetContentId)) continue;
      seenTargets.add(targetContentId);

      let libName = item.libraryId
        ? ((await defaultSiloClient.getLibraryNameById(item.libraryId)) ?? undefined)
        : undefined;

      const catalogItem = await defaultSiloClient.getCatalogItem(targetContentId);
      if (!libName && catalogItem?.library_ids?.length) {
        libName = (await defaultSiloClient.pickBestLibraryName(catalogItem.library_ids)) ?? undefined;
      }

      if (libName && isExcludedLibrary(libName)) {
        logger.debug(`[Webhook] Skipping excluded library "${libName}" item "${item.title ?? targetContentId}".`);
        continue;
      }
      if (!libName || !isAnimeLibrary(libName)) {
        logger.debug(`[Webhook] Skipping non-anime library "${libName ?? 'unknown'}" item "${item.title ?? targetContentId}".`);
        continue;
      }

      const itemTypeLower = (catalogItem?.type ?? item.kind ?? '').toLowerCase();
      const resolvedItemType =
        itemTypeLower === 'movie'
          ? 'Movie'
          : itemTypeLower === 'series'
            ? 'Series'
            : 'Episode';

      const seriesId =
        resolvedItemType === 'Episode' && catalogItem?.series_id
          ? catalogItem.series_id
          : item.seriesId || catalogItem?.content_id || targetContentId;

      let tvdbId = catalogItem?.tvdb_id ? String(catalogItem.tvdb_id) : undefined;
      let seriesTitle = item.title || catalogItem?.series_title || catalogItem?.title || targetContentId;

      if (!tvdbId && seriesId && seriesId !== targetContentId) {
        const seriesItem = await defaultSiloClient.getCatalogItem(seriesId);
        if (seriesItem?.tvdb_id) tvdbId = String(seriesItem.tvdb_id);
        if (seriesItem?.title) seriesTitle = seriesItem.title;
      }

      logger.info(
        `[Webhook] ${event.eventName || 'content.added'} for anime "${seriesTitle}" in "${libName}" (TVDB: ${tvdbId ?? 'unknown'}, Silo ID: ${seriesId}). Queuing series sync...`,
      );

      enqueueSeriesSync({
        tvdbId,
        siloSeriesId: seriesId,
        seriesName: seriesTitle,
        itemType: resolvedItemType,
        libraryName: libName,
        debounceMs: options?.debounceMs,
        customCatalogPath: options?.customCatalogPath,
        customOverridesPath: options?.customOverridesPath,
      });
    }
    return;
  }

  // 2. Ignore pure artwork edits on catalog.item.changed to avoid unnecessary rescans
  if (event.notificationType === 'ItemAdded' && event.change?.toLowerCase() === 'artwork') {
    logger.debug(
      `[Webhook] Ignoring artwork-only catalog.item.changed for content_id "${event.itemId}".`,
    );
    return;
  }

  // 3. Enrich event metadata (library name, series_id, external IDs) via Silo API
  await enrichEventFromSilo(event);

  const libraryName = event.libraryName;

  // 3b. Explicitly exclude configured libraries
  if (libraryName && isExcludedLibrary(libraryName)) {
    logger.info(
      `[Webhook] Library "${libraryName}" is explicitly excluded from sync. Skipping event for "${event.name}".`,
    );
    return;
  }

  const isPrivate = (libraryName && isPrivateAnimeLibrary(libraryName)) || false;
  const isAnime = (libraryName && isAnimeLibrary(libraryName)) || checkIfAnimeFallback(event);

  // 4. Handle catalog.item.changed: Continuous single-series sync
  if (event.notificationType === 'ItemAdded') {
    if (event.itemType !== 'Episode' && event.itemType !== 'Series' && event.itemType !== 'Movie') {
      logger.debug(
        `[Webhook] catalog.item.changed received for non-catalogable itemType "${event.itemType}" ("${event.name}"). Skipping continuous sync.`,
      );
      return;
    }

    if (isAnime) {
      const tvdbId =
        event.itemType === 'Movie'
          ? event.providerIds.tvdb
          : (event.seriesProviderIds.tvdb ??
            (event.itemType === 'Series' ? event.providerIds.tvdb : undefined));
      const siloSeriesId = event.itemType === 'Episode' ? event.seriesId : event.itemId;
      const seriesTitle = event.seriesName ?? event.name;

      logger.info(
        `[Webhook] catalog.item.changed received for anime ${event.itemType} "${seriesTitle}" (TVDB: ${tvdbId ?? 'unknown'}, Silo ID: ${siloSeriesId ?? 'unknown'}). Queuing series sync...`,
      );

      enqueueSeriesSync({
        tvdbId,
        siloSeriesId,
        seriesName: seriesTitle,
        itemType: event.itemType,
        libraryName,
        debounceMs: options?.debounceMs,
        customCatalogPath: options?.customCatalogPath,
        customOverridesPath: options?.customOverridesPath,
      });
    } else {
      logger.debug(
        `[Webhook] catalog.item.changed received for non-anime item "${event.seriesName ?? event.name}" in library "${libraryName}". Skipping continuous sync.`,
      );
    }
    return;
  }

  // 4b. Ignore any unrecognized or non-playback webhook event before checking user tokens
  if (event.notificationType !== 'PlaybackStart' && event.notificationType !== 'PlaybackStop') {
    const keys =
      rawPayload && typeof rawPayload === 'object' ? Object.keys(rawPayload).join(', ') : '';
    logger.warn(
      `[Webhook] Ignoring unrecognized/non-playback event "${event.eventName || event.notificationType}" (top-level keys: [${keys}]).`,
    );
    return;
  }

  // 5. Resolve Simkl / AniList tokens for this Silo profile
  const { token: simklToken, key: simklUserKey } = await resolveSimklToken(event);
  const { token: anilistToken, key: anilistUserKey } = resolveAniListToken(event);

  if (!simklToken && !anilistToken) {
    logger.warn(
      `Silo profile "${event.displayUser || event.userKey || event.username}" (key: "${event.userKey}") has no configured Simkl or AniList token. Nothing will be synced.`,
    );
    return;
  }

  // 5b. Handle session.started: immediately catch and alert on missing anime mappings
  if (event.notificationType === 'PlaybackStart') {
    if (isAnime) {
      logger.info(
        `[Webhook] session.started received for anime "${event.seriesName ?? event.name}". Checking for missing mappings...`,
      );
      checkAnimeMissingMappings(event);
    }
    logger.debug('[Webhook] session.started event processed. No scrobble queued.');
    return;
  }

  // 6. Only scrobble on session.stopped when completed (Silo completed flag or >= 80% progress)
  if (event.notificationType !== 'PlaybackStop') {
    logger.debug(`[Webhook] Ignoring unhandled event type "${event.notificationType}".`);
    return;
  }

  if (!event.isCompleted) {
    logger.debug(
      `[Webhook] session.stopped does not meet completion threshold (progress: ${Math.round(event.progressPercentage)}% < 80%, completed: ${Boolean(event.isCompleted)}). No scrobble queued.`,
    );
    return;
  }

  logger.info(
    `Processing playback completion for profile "${event.displayUser || event.userKey}": ${event.name}`,
  );

  const routeLabel = isAnime ? 'Anime' : 'Standard/Non-Anime';
  logger.info(`Library: "${libraryName ?? 'Unknown'}" -> Routing to ${routeLabel} pipeline.`);

  if (isAnime) {
    await processAnimeScrobble(
      event,
      { simklToken, anilistToken, simklUserKey, anilistUserKey },
      { isPrivate, libraryName },
      options,
    );
  } else {
    await processStandardScrobble(event, simklToken, {
      ...options,
      userKey: simklUserKey,
    });
  }
};
