/** ffprobe each upstream stream once and cache the result in SQLite. */
import { ffmpegEnv } from '../net/proxy';
import { spawn } from 'node:child_process';
import type { Db } from '../db';

export interface ProbeResult {
  /** normalized: mp4 | mkv | ts | webm | avi | hls | ... */
  container: string | null;
  duration: number | null;
  /** fps: frames per second when ffprobe reports a frame rate (older cached probes have none) */
  video: { codec: string; width: number | null; height: number | null; fps?: number; bitDepth?: number | null } | null;
  audio: ProbeAudio[];
  subtitles: ProbeSubtitle[];
}

/** title/default/forced were added later: results cached before that lack them */
export interface ProbeAudio { codec: string; language: string | null; channels: number | null; title?: string | null; default?: boolean }
export interface ProbeSubtitle { codec: string; language: string | null; title?: string | null; default?: boolean; forced?: boolean }

interface FfprobeStream {
  codec_type?: string; codec_name?: string; width?: number; height?: number; channels?: number;
  pix_fmt?: string; bits_per_raw_sample?: string;
  avg_frame_rate?: string; r_frame_rate?: string;
  tags?: Record<string, string>; disposition?: { attached_pic?: number; default?: number; forced?: number };
}
interface FfprobeOutput { format?: { format_name?: string; duration?: string }; streams?: FfprobeStream[] }

function normalizeContainer(formatName: string | undefined): string | null {
  if (!formatName) return null;
  if (formatName.includes('mp4') || formatName.includes('mov')) return 'mp4';
  if (formatName.includes('matroska')) return 'mkv';
  if (formatName === 'mpegts') return 'ts';
  return formatName.split(',')[0] ?? null;
}

/** "30000/1001" -> 29.97; null for 0/0 and nonsense */
export function parseFrameRate(raw: string | undefined): number | null {
  if (!raw) return null;
  const [n, d = '1'] = raw.split('/');
  const fps = Number(n) / Number(d);
  return Number.isFinite(fps) && fps > 0 && fps < 1000 ? Math.round(fps * 100) / 100 : null;
}

/**
 * Bits per sample of a video stream: from the pixel format ("yuv420p10le" -> 10, "p010le" -> 10),
 * else bits_per_raw_sample; 8 for plain formats; null when ffprobe says nothing.
 */
export function parseBitDepth(s: { pix_fmt?: string; bits_per_raw_sample?: string } | undefined): number | null {
  const f = s?.pix_fmt?.toLowerCase();
  if (f) {
    const m = /^p0(\d\d)/.exec(f) ?? /(\d+)(?:le|be)$/.exec(f);
    const bits = m ? Number(m[1]) : 8;
    return bits >= 8 && bits <= 16 ? bits : 8;
  }
  const raw = Number(s?.bits_per_raw_sample);
  return Number.isInteger(raw) && raw >= 8 && raw <= 16 ? raw : null;
}

/** A stream tag, case-insensitively (MP4 and MKV differ), trimmed; null when empty. */
function tag(s: FfprobeStream, name: string): string | null {
  for (const [k, v] of Object.entries(s.tags ?? {})) if (k.toLowerCase() === name && v.trim()) return v.trim();
  return null;
}

export function parseFfprobe(json: FfprobeOutput): ProbeResult {
  const streams = json.streams ?? [];
  const v = streams.find((s) => s.codec_type === 'video' && !s.disposition?.attached_pic);
  const duration = Number(json.format?.duration);
  const fps = parseFrameRate(v?.avg_frame_rate) ?? parseFrameRate(v?.r_frame_rate);
  return {
    container: normalizeContainer(json.format?.format_name),
    duration: Number.isFinite(duration) && duration > 0 ? duration : null,
    video: v?.codec_name ? { codec: v.codec_name, width: v.width ?? null, height: v.height ?? null, ...(fps ? { fps } : {}), bitDepth: parseBitDepth(v) } : null,
    // every stream of a type is listed, in order, so list position = ffmpeg's 0:a:N / 0:s:N
    audio: streams
      .filter((s) => s.codec_type === 'audio')
      .map((s) => ({
        codec: s.codec_name ?? 'unknown', language: tag(s, 'language'), channels: s.channels ?? null,
        title: tag(s, 'title'), default: s.disposition?.default === 1,
      })),
    subtitles: streams
      .filter((s) => s.codec_type === 'subtitle')
      .map((s) => ({
        codec: s.codec_name ?? 'unknown', language: tag(s, 'language'), title: tag(s, 'title'),
        default: s.disposition?.default === 1, forced: s.disposition?.forced === 1,
      })),
  };
}

/** Runs ffprobe with a hard timeout. Rejects with a message that never contains the URL. */
export function runFfprobe(url: string, timeoutMs = 15_000): Promise<ProbeResult> {
  return new Promise((resolve, reject) => {
    const args = [
      '-v', 'error', '-print_format', 'json', '-show_format', '-show_streams',
      '-analyzeduration', '3000000', '-probesize', '2000000', '-rw_timeout', String(timeoutMs * 1000),
      '-user_agent', 'AnyCast/0.1', url,
    ];
    const proc = spawn('ffprobe', args, { stdio: ['ignore', 'pipe', 'pipe'], env: ffmpegEnv() });
    let out = '';
    let err = '';
    const timer = setTimeout(() => proc.kill('SIGKILL'), timeoutMs);
    proc.stdout.on('data', (d: Buffer) => (out += d));
    proc.stderr.on('data', (d: Buffer) => (err += d));
    proc.on('error', () => {
      clearTimeout(timer);
      reject(new Error('ffprobe is not available'));
    });
    proc.on('close', (code) => {
      clearTimeout(timer);
      try {
        const parsed = JSON.parse(out) as FfprobeOutput;
        if (code === 0 && parsed.streams?.length) return resolve(parseFfprobe(parsed));
      } catch {
        // fall through
      }
      const reason = err.includes('Server returned') ? /Server returned ([^\n]+)/.exec(err)?.[1] : null;
      reject(new Error(code === null ? 'probe timed out' : `probe failed${reason ? ` (${reason.trim()})` : ''}`));
    });
  });
}

const LIVE_TTL_MS = 7 * 86400_000;

export class ProbeCache {
  private readonly inflight = new Map<string, Promise<ProbeResult>>();

  constructor(
    private readonly db: Db,
    private readonly probe: (url: string) => Promise<ProbeResult> = runFfprobe,
  ) {}

  cached(key: string): ProbeResult | null {
    const row = this.db.prepare('SELECT data, probed_at FROM probe_cache WHERE key = ?').get(key) as { data: string; probed_at: number } | undefined;
    if (!row) return null;
    if (key.startsWith('live:') && Date.now() - row.probed_at > LIVE_TTL_MS) return null;
    const data = JSON.parse(row.data) as ProbeResult;
    // probed before bit depth was recorded: probe again, so 10-bit video isn't sent to a device that only plays 8-bit
    if (data.video && !('bitDepth' in data.video)) return null;
    return data;
  }

  async get(key: string, url: () => string): Promise<ProbeResult> {
    const hit = this.cached(key);
    if (hit) return hit;
    let p = this.inflight.get(key);
    if (!p) {
      p = this.probe(url())
        .then((result) => {
          this.db
            .prepare('INSERT INTO probe_cache (key, data, probed_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET data = excluded.data, probed_at = excluded.probed_at')
            .run(key, JSON.stringify(result), Date.now());
          return result;
        })
        .finally(() => this.inflight.delete(key));
      this.inflight.set(key, p);
    }
    return p;
  }
}
