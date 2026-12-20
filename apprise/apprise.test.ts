import { test, expect, mock, describe, beforeEach, afterEach } from 'bun:test';
import { appConfig } from '../shared/config';
import { sendNotification } from './apprise';

describe('Apprise Notification Service', () => {
  let fetchMock: any;
  let originalConfig: any;

  beforeEach(() => {
    originalConfig = JSON.parse(JSON.stringify(appConfig));
    appConfig.simkl = {
      app_name: 'mock-simkl-app',
      client_id: 'mock-simkl-client-id',
      users: { 'test-user': 'mock-simkl-user-token' },
    };
    appConfig.apprise = {
      url: 'http://apprise-mock:8001/notify/apprise',
      tag: 'mapping',
    };

    fetchMock = mock(() => Promise.resolve(new Response(JSON.stringify({ ok: true }))));
    global.fetch = fetchMock;
  });

  afterEach(() => {
    Object.assign(appConfig, originalConfig);
    mock.restore();
  });

  test('should POST JSON with title, body, and default configured tag', async () => {
    sendNotification({
      title: 'Test Title',
      body: 'Test Body',
    });

    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(fetchMock).toHaveBeenCalled();
    const [url, options] = fetchMock.mock.calls[0];
    expect(url).toBe('http://apprise-mock:8001/notify/apprise');
    expect(options.method).toBe('POST');
    expect(options.headers.get('Content-Type')).toBe('application/json');

    const body = JSON.parse(options.body);
    expect(body).toEqual({
      title: 'Test Title',
      body: 'Test Body',
      tag: 'mapping',
    });
  });

  test('should allow per-message tag override and omit tag when neither is configured', async () => {
    sendNotification({
      title: 'Override Tag',
      body: 'Custom tag body',
      tag: 'alerts',
    });

    await new Promise((resolve) => setTimeout(resolve, 10));

    const firstBody = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(firstBody).toEqual({
      title: 'Override Tag',
      body: 'Custom tag body',
      tag: 'alerts',
    });

    appConfig.apprise = {
      url: 'http://apprise-mock:8001/notify/apprise',
    };

    sendNotification({
      title: 'No Tag',
      body: 'Untagged body',
    });

    await new Promise((resolve) => setTimeout(resolve, 10));

    const secondBody = JSON.parse(fetchMock.mock.calls[1][1].body);
    expect(secondBody).toEqual({
      title: 'No Tag',
      body: 'Untagged body',
    });
  });

  test('should skip fetch if apprise config is not present', async () => {
    appConfig.apprise = undefined;

    sendNotification({
      title: 'Test Title',
      body: 'Test Body',
    });

    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(fetchMock).not.toHaveBeenCalled();
  });
});
