import { afterEach, describe, expect, test } from 'bun:test';
import {
  clearProcessedEvents,
  formatProfileDisplayName,
  formatProfileKey,
  isAnimeLibrary,
  isExcludedLibrary,
  isPrivateAnimeLibrary,
  markEventProcessed,
  normalizeSiloWebhook,
} from './normalizer';

describe('Silo Webhook Normalizer', () => {
  afterEach(() => {
    clearProcessedEvents();
  });

  test('normalizes session.started for an episode (Silo sends media_type="series" + episode_name)', () => {
    const ev = normalizeSiloWebhook({
      event_id: 'evt-start-1',
      event_name: 'session.started',
      payload: {
        session_id: 'sess-1',
        seq: 1,
        state: 'playing',
        session: {
          session_id: 'sess-1',
          user_id: '7',
          username: 'daniel',
          profile_id: 'p-owner',
          profile_name: 'Daniel',
          content_id: 'episode-123',
          media_title: 'Frieren',
          media_type: 'series',
          series_name: 'Frieren',
          episode_name: 'The Journey Begins',
          season_number: 1,
          episode_number: 1,
          position_seconds: 12,
        },
      },
    });

    expect(ev.eventId).toBe('evt-start-1');
    expect(ev.notificationType).toBe('PlaybackStart');
    expect(ev.userKey).toBe('7:p-owner');
    expect(ev.username).toBe('daniel');
    expect(ev.displayUser).toBe('daniel');
    expect(ev.itemType).toBe('Episode');
    expect(ev.itemId).toBe('episode-123');
    expect(ev.seriesName).toBe('Frieren');
    expect(ev.name).toBe('The Journey Begins');
    expect(ev.seasonNumber).toBe(1);
    expect(ev.episodeNumber).toBe(1);
    expect(ev.isCompleted).toBe(false);
  });

  test('normalizes session.stopped with completed=true and distinct profile display name', () => {
    const ev = normalizeSiloWebhook({
      event_id: 'evt-stop-1',
      event_name: 'session.stopped',
      payload: {
        session_id: 'sess-2',
        seq: 5,
        state: 'stopped',
        history: {
          session_id: 'sess-2',
          user_id: '7',
          username: 'daniel',
          profile_id: 'p-kids',
          profile_name: 'Kids',
          media_item_id: 'movie-456',
          media_title: 'Your Name.',
          media_type: 'movie',
          watched_seconds: 5400,
          duration_seconds: 6360,
          completed: true,
        },
      },
    });

    expect(ev.notificationType).toBe('PlaybackStop');
    expect(ev.userKey).toBe('7:p-kids');
    expect(ev.displayUser).toBe('daniel (Kids)');
    expect(ev.itemType).toBe('Movie');
    expect(ev.itemId).toBe('movie-456');
    expect(ev.name).toBe('Your Name.');
    expect(ev.isCompleted).toBe(true);
    expect(Math.round(ev.progressPercentage)).toBe(85);
  });

  test('computes completion from 80% progress threshold when completed flag is false', () => {
    const ev = normalizeSiloWebhook({
      event_id: 'evt-stop-2',
      event_name: 'session.stopped',
      payload: {
        history: {
          session_id: 'sess-3',
          user_id: '1',
          username: 'alice',
          profile_id: 'p-1',
          media_item_id: 'ep-1',
          media_title: 'Pilot',
          media_type: 'episode',
          series_title: 'Breaking Bad',
          season_number: 1,
          episode_number: 1,
          watched_seconds: 810,
          duration_seconds: 1000,
          completed: false,
        },
      },
    });

    expect(ev.isCompleted).toBe(true);
    expect(ev.progressPercentage).toBe(81);
  });

  test('reports 100% progress when completed=true even if watched_seconds is 0', () => {
    const ev = normalizeSiloWebhook({
      event_id: 'evt-stop-3',
      event_name: 'session.stopped',
      payload: {
        history: {
          session_id: 'sess-4',
          user_id: '1',
          username: 'daniel',
          profile_id: 'p-1',
          media_item_id: 'ep-2',
          media_title: 'Episode 2',
          media_type: 'episode',
          series_title: 'Frieren',
          season_number: 1,
          episode_number: 2,
          watched_seconds: 0,
          duration_seconds: 1440,
          completed: true,
        },
      },
    });

    expect(ev.isCompleted).toBe(true);
    expect(ev.progressPercentage).toBe(100);
  });

  test('normalizes catalog.item.changed and catalog.library.changed', () => {
    const itemEv = normalizeSiloWebhook({
      event_id: 'evt-item-1',
      event_name: 'catalog.item.changed',
      payload: {
        library_id: '3',
        content_id: 'series-99',
        change: 'metadata_updated',
      },
    });
    expect(itemEv.notificationType).toBe('ItemAdded');
    expect(itemEv.libraryId).toBe('3');
    expect(itemEv.itemId).toBe('series-99');
    expect(itemEv.change).toBe('metadata_updated');

    const libEv = normalizeSiloWebhook({
      event_id: 'evt-lib-1',
      event_name: 'catalog.library.changed',
      payload: {
        library_id: '3',
        reason: 'scan',
        new: 4,
        updated: 1,
        missing: 0,
      },
    });
    expect(libEv.notificationType).toBe('LibraryChanged');
    expect(libEv.libraryId).toBe('3');
    expect(libEv.libraryChanges).toEqual({
      reason: 'scan',
      newCount: 4,
      updatedCount: 1,
      missingCount: 0,
      matchedFiles: 0,
      retriedItems: 0,
    });
  });

  test('normalizes Silo built-in content.added and notification.created webhooks', () => {
    const contentEv = normalizeSiloWebhook({
      event: 'content.added',
      channel_id: 'ch-1',
      items: [
        {
          kind: 'episode',
          library_id: 3,
          series_id: 'series-frieren',
          series_title: 'Frieren',
          episode_count: 1,
        },
        {
          kind: 'movie',
          library_id: 8,
          item_id: 'movie-yn',
          title: 'Your Name.',
        },
      ],
    });
    expect(contentEv.notificationType).toBe('ContentAdded');
    expect(contentEv.contentItems).toHaveLength(2);
    expect(contentEv.contentItems?.[0]).toEqual({
      kind: 'episode',
      libraryId: '3',
      seriesId: 'series-frieren',
      itemId: undefined,
      title: 'Frieren',
    });

    const notifEv = normalizeSiloWebhook({
      event: 'notification.created',
      delivery_id: 'del-1',
      library_id: 3,
      type: 'episode.available',
      series: { id: 'series-aot', title: 'Attack on Titan' },
      episode: { id: 'ep-aot-2', title: 'That Day', season_number: 1, episode_number: 2 },
    });
    expect(notifEv.notificationType).toBe('ContentAdded');
    expect(notifEv.eventId).toBe('del-1');
    expect(notifEv.contentItems?.[0]?.seriesId).toBe('series-aot');
    expect(notifEv.contentItems?.[0]?.libraryId).toBe('3');
  });

  test('normalizes plugin.test event', () => {
    const ev = normalizeSiloWebhook({ event_name: 'plugin.test', payload: { test: true } });
    expect(ev.notificationType).toBe('Test');
  });

  test('deduplicates non-empty event IDs and never deduplicates empty IDs', () => {
    expect(markEventProcessed('evt-dup')).toBe(false);
    expect(markEventProcessed('evt-dup')).toBe(true);
    expect(markEventProcessed('')).toBe(false);
    expect(markEventProcessed('')).toBe(false);
    expect(markEventProcessed(undefined)).toBe(false);
  });

  test('profile key and display name helpers format consistently', () => {
    expect(formatProfileKey('7', 'p-owner', 'daniel')).toBe('7:p-owner');
    expect(formatProfileKey('', '', 'daniel')).toBe('daniel');
    expect(formatProfileDisplayName('daniel', 'Daniel', 1)).toBe('daniel');
    expect(formatProfileDisplayName('daniel', 'Kids', 2)).toBe('daniel (Kids)');
  });

  test('library classification respects excluded, private, and anime lists', () => {
    expect(isExcludedLibrary('Home Videos', ['Home Videos'])).toBe(true);
    expect(isPrivateAnimeLibrary('Other Anime', ['Other Anime'])).toBe(true);
    expect(
      isAnimeLibrary('Other Anime', {
        animeLibraries: ['Anime'],
        privateAnimeLibraries: ['Other Anime'],
      }),
    ).toBe(true);
    expect(
      isAnimeLibrary('Anime', {
        animeLibraries: ['Anime'],
        excludedLibraries: ['Anime'],
      }),
    ).toBe(false);
  });
});
