/**
 * Pure utility functions for AuthStore and authentication state resolution.
 */

export function isCustomUser(selectedUser: string): boolean {
  return selectedUser === '__custom__';
}

export function resolveTargetUsername(selectedUser: string, customUsername: string): string {
  return isCustomUser(selectedUser) ? customUsername.trim() : selectedUser;
}

export function resolveDefaultUser(
  currentSelected: string,
  siloProfiles?: { id: string; name: string }[],
): string {
  if (!currentSelected && siloProfiles?.length) {
    return siloProfiles[0].id;
  }
  return currentSelected;
}

export function getSimklAuthUrl(userKey: string): string {
  return `/auth/login?username=${encodeURIComponent(userKey)}`;
}

export function getAniListAuthUrl(userKey: string): string {
  return `/auth/anilist/login?username=${encodeURIComponent(userKey)}`;
}
