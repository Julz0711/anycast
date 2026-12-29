import { fetch as undiciFetch, ProxyAgent } from 'undici';

/**
 * Optional HTTP proxy for everything that talks to the IPTV provider (PROVIDER_PROXY), e.g. the
 * HTTP proxy of a Gluetun VPN container: http://gluetun:8888. Covers the Xtream API, EPG, streams
 * (fetch and FFmpeg/ffprobe) and provider artwork. Everything else (OpenSubtitles, OpenLigaDB,
 * your own devices) keeps the normal connection.
 *
 * If the proxy is down, provider requests fail instead of going around it.
 */

let proxyUrl: string | null = null;
let agent: ProxyAgent | null = null;

/** Reads PROVIDER_PROXY. Empty = no proxy. Throws on anything that isn't an http:// URL. */
export function proxyFromEnv(env: NodeJS.ProcessEnv): string | null {
  const raw = env.PROVIDER_PROXY?.trim();
  if (!raw || /^(0|false|no|off|none)$/i.test(raw)) return null;
  let url: URL;
  try {
    url = new URL(raw.includes('://') ? raw : `http://${raw}`);
  } catch {
    throw new Error('PROVIDER_PROXY must look like http://gluetun:8888');
  }
  if (url.protocol !== 'http:') throw new Error('PROVIDER_PROXY must be an http:// proxy (e.g. http://gluetun:8888)');
  return url.href.replace(/\/+$/, '');
}

export function setProviderProxy(url: string | null): void {
  if (url === proxyUrl) return;
  void agent?.close().catch(() => undefined);
  proxyUrl = url;
  agent = url ? new ProxyAgent(url) : null;
}

export function providerProxy(): string | null {
  return proxyUrl;
}

/** The proxy address without a password, for logs. */
export function providerProxyLabel(): string | null {
  if (!proxyUrl) return null;
  const u = new URL(proxyUrl);
  return `${u.protocol}//${u.host}`;
}

/** fetch() for provider URLs: through PROVIDER_PROXY when set. */
export const providerFetch: typeof fetch = (input, init) => {
  if (!agent) return fetch(input, init);
  return undiciFetch(input as Parameters<typeof undiciFetch>[0], {
    ...(init as Parameters<typeof undiciFetch>[1]),
    dispatcher: agent,
  }) as unknown as Promise<Response>;
};

/**
 * Environment for FFmpeg/ffprobe processes that open provider URLs. FFmpeg reads http_proxy for
 * http:// and https:// inputs; local addresses stay direct.
 */
export function ffmpegEnv(): NodeJS.ProcessEnv {
  if (!proxyUrl) return process.env;
  return { ...process.env, http_proxy: proxyUrl, no_proxy: 'localhost,127.0.0.1,::1' };
}
