import { resolve } from 'path';

export type UserTokenEntry =
  | string
  | {
      token: string;
      refresh_token?: string;
      expires_at?: number;
    };

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface AniListConfig {
  client_id?: string;
  client_secret?: string;
  redirect_uri?: string;
  users?: Record<string, UserTokenEntry>;
}

export interface SiloConfig {
  url: string;
  api_key: string;
  webhook_secret?: string;
  excluded_libraries?: string[];
  anime_libraries?: string[];
  private_anime_libraries?: string[];
  continuous_sync?: {
    enabled?: boolean;
    debounce_ms?: number;
  };
}

export type Config = {
  silo?: SiloConfig;
  simkl: {
    app_name: string;
    client_id: string;
    client_secret?: string;
    redirect_uri?: string;
    users: Record<string, UserTokenEntry>;
  };
  anilist?: AniListConfig;
  apprise?: { url: string; tag?: string };
  logging?: {
    level?: LogLevel;
  };
};

let appConfig: Config;
let activeConfigPath: string | null = null;

const localConfigPath = resolve('./config.toml'); // local file for dev
const deployedConfigPath = '/config/config.toml'; // config file when deployed to container under /config

const localConfig = Bun.file(localConfigPath);
const deployedConfig = Bun.file(deployedConfigPath);

export function validateConfig(config: any): asserts config is Config {
  if (!config || typeof config !== 'object') {
    throw new Error('Config is not a valid object.');
  }

  if (config.silo) {
    if (!config.silo.url || !config.silo.api_key) {
      throw new Error('Optional "silo" block is present but missing "url" or "api_key".');
    }
  }

  if (!config.simkl?.app_name || !config.simkl?.client_id) {
    throw new Error('Missing required "simkl" fields (app_name or client_id).');
  }

  if (!config.simkl.users || typeof config.simkl.users !== 'object') {
    config.simkl.users = {};
  }

  if (config.anilist) {
    if (!config.anilist.users || typeof config.anilist.users !== 'object') {
      config.anilist.users = {};
    }
  }

  if (config.apprise) {
    if (!config.apprise.url) {
      throw new Error(
        'Optional "apprise" block is present but missing required sub-property (url).',
      );
    }
  }

  if (config.logging) {
    if (config.logging.level) {
      const validLevels = ['debug', 'info', 'warn', 'error'];
      if (!validLevels.includes(String(config.logging.level).toLowerCase())) {
        throw new Error(
          `Invalid "logging.level" value "${config.logging.level}". Allowed values: debug, info, warn, error.`,
        );
      }
    }
  }
}

try {
  let targetPath: string | null = null;

  if (await localConfig.exists()) {
    targetPath = localConfigPath;
  } else if (await deployedConfig.exists()) {
    targetPath = deployedConfigPath;
  }

  if (!targetPath) {
    throw new Error('No config.toml file exists.');
  }
  const { default: config } = await import(targetPath);
  validateConfig(config);
  appConfig = config;
  activeConfigPath = targetPath;
} catch (error) {
  console.error('❌ Configuration Error:');
  if (error instanceof Error) {
    console.error(`${error.message}`);
  } else {
    console.error('Could not find, read, or parse "config.toml" at runtime.');
  }
  process.exit(1);
}

const escapeRegExp = (str: string): string => {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
};

const BARE_TOML_KEY = /^[A-Za-z0-9_-]+$/;

export const formatTomlKey = (key: string): string => {
  if (BARE_TOML_KEY.test(key)) {
    return key;
  }
  const escaped = key.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  return `"${escaped}"`;
};

export const extractUserAccessToken = (entry?: UserTokenEntry): string | null => {
  if (!entry) return null;
  if (typeof entry === 'string') return entry;
  return entry.token || null;
};

const saveTokenToTomlSection = async (
  sectionHeader: 'simkl.users' | 'anilist.users',
  userKey: string,
  token: UserTokenEntry,
): Promise<void> => {
  if (!activeConfigPath) {
    throw new Error('Active config.toml file path is unknown.');
  }

  const file = Bun.file(activeConfigPath);
  let content = await file.text();

  let tokenValueStr: string;
  if (typeof token === 'string') {
    tokenValueStr = `"${token}"`;
  } else {
    const parts = [`token = "${token.token}"`];
    if (token.refresh_token) parts.push(`refresh_token = "${token.refresh_token}"`);
    if (token.expires_at) parts.push(`expires_at = ${token.expires_at}`);
    tokenValueStr = `{ ${parts.join(', ')} }`;
  }

  const formattedKey = formatTomlKey(userKey);
  const escapedBare = escapeRegExp(userKey);
  const escapedFormatted = escapeRegExp(formattedKey);
  const keyPattern =
    formattedKey === userKey ? `(?:${escapedBare}|"${escapedBare}")` : `(?:${escapedFormatted}|${escapedBare})`;

  const escapedHeader = escapeRegExp(`[${sectionHeader}]`);
  const sectionRegex = new RegExp(`${escapedHeader}([\\s\\S]*?)(?=\\n\\[|\\s*$)`);
  const match = content.match(sectionRegex);

  if (match) {
    const userLineRegex = new RegExp(`^(\\s*${keyPattern}\\s*=\\s*).*$`, 'm');
    if (userLineRegex.test(match[0])) {
      const updatedSection = match[0].replace(userLineRegex, `${formattedKey} = ${tokenValueStr}`);
      content = content.replace(sectionRegex, updatedSection);
    } else {
      const updatedSection = `${match[0].trimEnd()}\n${formattedKey} = ${tokenValueStr}\n`;
      content = content.replace(sectionRegex, updatedSection);
    }
  } else {
    content = `${content.trimEnd()}\n\n[${sectionHeader}]\n${formattedKey} = ${tokenValueStr}\n`;
  }

  await Bun.write(activeConfigPath, content);
};

export const saveUserToken = async (userKey: string, token: UserTokenEntry): Promise<void> => {
  await saveTokenToTomlSection('simkl.users', userKey, token);
  if (!appConfig.simkl.users) {
    appConfig.simkl.users = {};
  }
  appConfig.simkl.users[userKey] = token;
};

export const saveAniListUserToken = async (
  userKey: string,
  token: UserTokenEntry,
): Promise<void> => {
  await saveTokenToTomlSection('anilist.users', userKey, token);
  if (!appConfig.anilist) {
    appConfig.anilist = { users: {} };
  }
  if (!appConfig.anilist.users) {
    appConfig.anilist.users = {};
  }
  appConfig.anilist.users[userKey] = token;
};

export { activeConfigPath, appConfig };
