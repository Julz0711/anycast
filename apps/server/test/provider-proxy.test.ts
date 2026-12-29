import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { proxyFromEnv, providerFetch, providerProxyLabel, setProviderProxy } from '../src/net/proxy';
import { runFfprobe } from '../src/playback/probe';
import { XtreamClient } from '../src/xtream/client';

/**
 * "provider.test" only resolves inside the proxy, so a request that reaches the provider must have
 * gone through it.
 */
let target: http.Server;
let proxy: http.Server;
let targetPort = 0;
let proxyPort = 0;
const seen: string[] = [];
let tsFile = '';

const listen = (s: http.Server) => new Promise<number>((r) => s.listen(0, '127.0.0.1', () => r((s.address() as net.AddressInfo).port)));
const mapHost = (host: string) => (host === 'provider.test' ? '127.0.0.1' : host);

beforeAll(async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'anycast-proxy-'));
  tsFile = path.join(dir, 'a.ts');
  execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=160x120:rate=25', '-t', '1', '-c:v', 'libx264', '-f', 'mpegts', tsFile]);
  target = http.createServer((req, res) => {
    if (req.url?.startsWith('/player_api.php')) {
      res.setHeader('content-type', 'application/json');
      return res.end(JSON.stringify({ user_info: { auth: 1, status: 'Active', max_connections: '1' }, server_info: { timezone: 'UTC' } }));
    }
    if (req.url === '/live/a.ts') {
      res.setHeader('content-type', 'video/mp2t');
      return res.end(readFileSync(tsFile));
    }
    res.statusCode = 404;
    res.end();
  });
  targetPort = await listen(target);
  proxy = http.createServer((req, res) => {
    // plain HTTP proxying (absolute URL), as FFmpeg does it
    seen.push(`GET ${req.url}`);
    const u = new URL(req.url!);
    const up = http.request({ host: mapHost(u.hostname), port: u.port, path: u.pathname + u.search, method: req.method, headers: req.headers }, (r) => {
      res.writeHead(r.statusCode ?? 502, r.headers);
      r.pipe(res);
    });
    up.on('error', () => res.writeHead(502).end());
    req.pipe(up);
  });
  proxy.on('connect', (req, socket, head) => {
    seen.push(`CONNECT ${req.url}`);
    const [host, port] = req.url!.split(':');
    const up = net.connect(Number(port), mapHost(host!), () => {
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      up.write(head);
      up.pipe(socket);
      socket.pipe(up);
    });
    up.on('error', () => socket.destroy());
    socket.on('error', () => up.destroy());
  });
  proxyPort = await listen(proxy);
});

afterEach(() => {
  setProviderProxy(null);
  seen.length = 0;
});

afterAll(() => {
  target.close();
  proxy.close();
});

describe('PROVIDER_PROXY', () => {
  it('parses the env value', () => {
    expect(proxyFromEnv({})).toBeNull();
    expect(proxyFromEnv({ PROVIDER_PROXY: ' off ' })).toBeNull();
    expect(proxyFromEnv({ PROVIDER_PROXY: 'http://gluetun:8888' })).toBe('http://gluetun:8888');
    expect(proxyFromEnv({ PROVIDER_PROXY: 'gluetun:8888/' })).toBe('http://gluetun:8888');
    expect(() => proxyFromEnv({ PROVIDER_PROXY: 'socks5://gluetun:1080' })).toThrow(/http:\/\//);
    setProviderProxy('http://user:secret@gluetun:8888');
    expect(providerProxyLabel()).toBe('http://gluetun:8888');
  });

  it('sends the Xtream API through the proxy', async () => {
    setProviderProxy(`http://127.0.0.1:${proxyPort}`);
    const client = new XtreamClient({ url: `http://provider.test:${targetPort}`, username: 'u', password: 'p' }, { retries: 0, timeoutMs: 5000 });
    const auth = await client.authenticate();
    expect(auth.user_info.auth).toBe(1);
    expect(seen.some((s) => s.includes(`provider.test:${targetPort}`))).toBe(true);
  });

  it('fails instead of going around a proxy that is down', async () => {
    const dead = net.createServer();
    const port = await new Promise<number>((r) => dead.listen(0, '127.0.0.1', () => r((dead.address() as net.AddressInfo).port)));
    dead.close();
    setProviderProxy(`http://127.0.0.1:${port}`);
    await expect(providerFetch(`http://127.0.0.1:${targetPort}/live/a.ts`)).rejects.toThrow();
  });

  it('goes direct without a proxy', async () => {
    const res = await providerFetch(`http://127.0.0.1:${targetPort}/live/a.ts`);
    expect(res.status).toBe(200);
    await res.arrayBuffer();
    expect(seen).toEqual([]);
  });

  it('sends ffprobe/FFmpeg stream reads through the proxy', async () => {
    setProviderProxy(`http://127.0.0.1:${proxyPort}`);
    const probe = await runFfprobe(`http://provider.test:${targetPort}/live/a.ts`, 10_000);
    expect(probe.video?.codec).toBe('h264');
    expect(seen).toContain(`GET http://provider.test:${targetPort}/live/a.ts`);
  });
});
