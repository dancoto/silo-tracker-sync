import { appConfig } from '../shared/config';
import type { AppriseMessage } from './models';

export const sendNotification = (message: AppriseMessage): void => {
  if (!appConfig.apprise?.url) {
    console.warn('Apprise configuration is missing; notification skipped.');
    return;
  }

  const headers = new Headers();
  headers.append('Content-Type', 'application/json');

  const tag = message.tag ?? appConfig.apprise.tag;
  const payload: Record<string, string> = {
    title: message.title,
    body: message.body,
  };
  if (tag) {
    payload.tag = tag;
  }

  fetch(appConfig.apprise.url, {
    headers,
    method: 'POST',
    body: JSON.stringify(payload),
  }).catch((error) => {
    console.error('Failed to send background Apprise notification:', error);
  });
};
