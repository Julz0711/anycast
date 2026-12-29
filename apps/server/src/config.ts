import type { HwAccelSetting } from '@anycast/shared';
import { config as loadDotenv } from 'dotenv';
import { proxyFromEnv } from './net/proxy';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export interface XtreamCredentials {
  url: string;
  username: string;
  password: string;
}

export interface BufferConfig {
  /** record live channels while watched (and pinned ones always) */
  enabled: boolean;
  /** per-channel cap, in milliseconds of recorded media */
  maxMsPerChannel: number;
  /** total cap over all channels, in bytes */
  maxBytes: number;
  /** keep recording this long after the last viewer leaves */
  graceMs: number;
  /** target segment length (cuts land on the next keyframe) */
  segmentSeconds: number;
  /** pinned recorders that drop are restarted after this delay */
  retryMs: number;
}

export const DEFAULT_BUFFER: BufferConfig = {
  enabled: true,
  maxMsPerChannel: 2 * 3600_000,
  maxBytes: 20 * 1024 ** 3,
  graceMs: 10 * 60_000,
  segmentSeconds: 6,
  retryMs: 10_000,
};

export interface Config {
  port: number;
  host: string;
  dataDir: string;
  bufferDir: string;
  webDist: string | null;
  secret: string;
  admin: { username: string; password: string } | null;
  xtream: XtreamCredentials | null;
  logLevel: string;
  /**
   * Which X-Forwarded-* to believe (TRUST_PROXY). `true` in .env means one proxy in front (Nginx
   * Proxy Manager): the client address is the one that proxy saw, so a client can't fake its
   * address by sending its own X-Forwarded-For. A number is that many proxies; addresses/CIDRs are
   * trusted proxies.
   */
  trustProxy: boolean | number | string;
  /**
   * A password alone signs in from the internet too (ANYCAST_PASSWORD_OUTSIDE, default off). Off:
   * from the internet, a device signs in only with a code a signed-in device approves.
   */
  passwordFromInternet?: boolean;
  /** background sync scheduler; tests turn it off */
  scheduler: boolean;
  /** rolling live buffer; missing fields take DEFAULT_BUFFER values */
  buffer?: Partial<BufferConfig>;
  /** scrub thumbnail cache cap in bytes (default 2 GB), under DATA_DIR/thumbs */
  thumbsMaxBytes?: number;
  /** hardware H.264 encoding for full transcodes (ANYCAST_HWACCEL, ANYCAST_VAAPI_DEVICE); off when missing */
  hwaccel?: { setting: HwAccelSetting; device: string };
  /** automatic daily backups kept in DATA_DIR/backups (default 7); 0 = off */
  backupKeep?: number;
  /** OpenSubtitles login from .env (OPENSUBTITLES_API_KEY, _USERNAME, _PASSWORD); one entered in the app wins */
  opensubtitles?: { apiKey: string; username: string | null; password: string | null } | null;
  /** Bundesliga fixtures from OpenLigaDB name "BL" guide entries (FOOTBALL_FIXTURES=off turns it off); off when missing */
  footballFixtures?: boolean;
  /** HTTP proxy for provider traffic only (PROVIDER_PROXY, e.g. a Gluetun VPN container); null = direct */
  providerProxy?: string | null;
}

const num = (v: string | undefined): number | null => {
  const n = Number(v?.trim());
  return v?.trim() && Number.isFinite(n) && n >= 0 ? n : null;
};

export function bufferFromEnv(env: NodeJS.ProcessEnv): Partial<BufferConfig> {
  const out: Partial<BufferConfig> = {};
  const hours = num(env.BUFFER_MAX_HOURS_PER_CHANNEL);
  const gb = num(env.BUFFER_MAX_GB);
  const grace = num(env.BUFFER_GRACE_MINUTES);
  if (hours !== null) out.maxMsPerChannel = hours * 3600_000;
  if (gb !== null) out.maxBytes = gb * 1024 ** 3;
  if (grace !== null) out.graceMs = grace * 60_000;
  if (/^(0|false|no|off)$/i.test(env.BUFFER_ENABLED?.trim() ?? '')) out.enabled = false;
  return out;
}

const HW_SETTINGS: readonly HwAccelSetting[] = ['auto', 'off', 'vaapi', 'qsv', 'nvenc'];

/** ANYCAST_HWACCEL=auto|off|vaapi|qsv|nvenc (default auto; anything else counts as auto), ANYCAST_VAAPI_DEVICE (default /dev/dri/renderD128). */
export function hwaccelFromEnv(env: NodeJS.ProcessEnv): { setting: HwAccelSetting; device: string } {
  const v = env.ANYCAST_HWACCEL?.trim().toLowerCase() ?? '';
  const setting = /^(0|false|no|none|software)$/.test(v) ? 'off' : (HW_SETTINGS.find((s) => s === v) ?? 'auto');
  return { setting, device: env.ANYCAST_VAAPI_DEVICE?.trim() || '/dev/dri/renderD128' };
}

export const VERSION = '0.1.0';

const serverDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = path.resolve(serverDir, '../..');

/** Loads .env from the working directory, then from the repo root (first value wins). */
export function loadEnvFiles(): void {
  for (const file of [path.resolve('.env'), path.join(repoRoot, '.env')]) {
    if (existsSync(file)) loadDotenv({ path: file, quiet: true } as Parameters<typeof loadDotenv>[0]);
  }
}

export function xtreamFromEnv(env: NodeJS.ProcessEnv): XtreamCredentials | null {
  const url = env.XTREAM_URL?.trim();
  const username = env.XTREAM_USERNAME?.trim();
  const password = env.XTREAM_PASSWORD?.trim();
  if (!url || !username || !password) return null;
  return { url: url.replace(/\/+$/, ''), username, password };
}

/** TRUST_PROXY: true/yes = 1 proxy, a number = that many, anything else = trusted proxy addresses (comma-separated). */
export function trustProxyFromEnv(v: string | undefined): boolean | number | string {
  const t = v?.trim() ?? '';
  if (!t || /^(0|false|no|off)$/i.test(t)) return false;
  if (/^(true|yes|on)$/i.test(t)) return 1;
  if (/^\d+$/.test(t)) return Number(t);
  return t;
}

export function configFromEnv(env: NodeJS.ProcessEnv = process.env): Config {
  const secret = env.ANYCAST_SECRET?.trim() ?? '';
  if (secret.length < 16) {
    throw new Error('ANYCAST_SECRET must be set to a random string of at least 16 characters');
  }
  const resolveDir = (v: string | undefined, fallback: string) => path.resolve(v?.trim() || fallback);
  const webDist = env.WEB_DIST?.trim() ? path.resolve(env.WEB_DIST.trim()) : path.join(repoRoot, 'apps/web/dist');
  const adminUser = env.ANYCAST_ADMIN_USER?.trim();
  const adminPassword = env.ANYCAST_ADMIN_PASSWORD;
  return {
    port: Number(env.PORT) || 8787,
    host: env.HOST?.trim() || '0.0.0.0',
    dataDir: resolveDir(env.DATA_DIR, './data'),
    bufferDir: resolveDir(env.BUFFER_DIR, './buffer'),
    webDist: existsSync(webDist) ? webDist : null,
    secret,
    admin: adminUser && adminPassword ? { username: adminUser, password: adminPassword } : null,
    xtream: xtreamFromEnv(env),
    opensubtitles: env.OPENSUBTITLES_API_KEY?.trim()
      ? { apiKey: env.OPENSUBTITLES_API_KEY.trim(), username: env.OPENSUBTITLES_USERNAME?.trim() || null, password: env.OPENSUBTITLES_PASSWORD?.trim() || null }
      : null,
    footballFixtures: !/^(0|false|no|off)$/i.test(env.FOOTBALL_FIXTURES?.trim() ?? ''),
    providerProxy: proxyFromEnv(env),
    logLevel: env.LOG_LEVEL?.trim() || 'info',
    trustProxy: trustProxyFromEnv(env.TRUST_PROXY),
    passwordFromInternet: /^(1|true|yes|on)$/i.test(env.ANYCAST_PASSWORD_OUTSIDE?.trim() ?? ''),
    scheduler: true,
    buffer: bufferFromEnv(env),
    hwaccel: hwaccelFromEnv(env),
    ...(num(env.ANYCAST_BACKUP_KEEP) !== null ? { backupKeep: Math.floor(num(env.ANYCAST_BACKUP_KEEP)!) } : {}),
    ...(num(env.THUMBS_MAX_GB) !== null ? { thumbsMaxBytes: num(env.THUMBS_MAX_GB)! * 1024 ** 3 } : {}),
  };
}
