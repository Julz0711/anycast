/**
 * HLS sessions backed by FFmpeg writing into a temp dir. Sessions are shared by key and killed
 * after 60 s without requests.
 *
 * VOD seeking: the playlist is generated up front (fixed SEGMENT_SECONDS slots over the probed
 * duration) so players see the full timeline. Requesting a slot that the current FFmpeg run
 * will not reach soon restarts FFmpeg with input seeking at slot * SEGMENT_SECONDS (a slot earlier
 * when it also writes subtitles, see SUB_LEAD) and
 * -start_number slot. Source timestamps are kept (-copyts), so segments carry their true media
 * time and players place them correctly even though stream-copied cuts land on the nearest
 * keyframe. Runs ahead of playback are paused (SIGSTOP) to bound disk and upstream usage.
 *
 * VOD subtitles (PB-3): each run also writes the item's text subtitle tracks as WebVTT. Their cues
 * are gathered across runs and served as HLS subtitle renditions over the same slots
 * (master.m3u8 -> subs/{k}.m3u8 -> subs/{k}/{slot}.vtt). Cue times are source timestamps, like
 * the segments, so players place them on the same timeline (no X-TIMESTAMP-MAP: cue time 0 is
 * media time 0).
 *
 * Hardware encoding (full transcodes, see hwaccel.ts): a run on a hardware encoder that fails
 * before writing a segment is started again on libx264, the session stays on libx264, and the
 * encoder is reported as failed (software for every new session for a while).
 */
import { ffmpegEnv } from '../net/proxy';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, stat, unlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Readable } from 'node:stream';
import { buildHlsArgs, completedSegments, runInit, runPlaylist, runSegment, SOFTWARE, type HlsPipeline, type VideoEncoder } from './ffmpeg';
import type { Lease } from './upstream';
import { cueKey, formatVtt, parseVtt, type Cue } from './webvtt';

const SEGMENT_SECONDS = 6;
const LIVE_SEGMENT_SECONDS = 4;
const IDLE_MS = 60_000;
/**
 * Movies and episodes: Safari's own HLS player (iPhone, iPad) buffers minutes ahead and then asks
 * for nothing for a while; a session reaped in that quiet has to start FFmpeg again, which costs a
 * restart. Players that leave say so (/api/play/stop), and playing keeps it alive (keepAlive).
 */
const VOD_IDLE_MS = 5 * 60_000;
const WAIT_MS = 45_000;
const LOOKAHEAD = 4;
const PAUSE_AHEAD = 12;
const RESUME_AHEAD = 6;
/** segments kept behind the last request: the player asks up to a minute (10 slots) ahead, so a skip back still finds its segment */
const KEEP_BEHIND = 20;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * What went wrong, in words for the player, from FFmpeg's stderr: the provider's HTTP answer or a
 * network failure on the way to it, else the fallback.
 */
export function ffmpegFailure(stderr: string, fallback: string): string {
  const http = /Server returned (\d{3})(?: ([^\r\n]*))?/i.exec(stderr) ?? /HTTP error (\d{3})(?: ([^\r\n]*))?/i.exec(stderr);
  if (http) {
    const code = Number(http[1]);
    const what = `HTTP ${code}${http[2] ? ` ${http[2].trim()}` : ''}`;
    if (code === 401 || code === 403 || code === 429 || code === 458 || code === 509) {
      return `The provider refused the stream (${what}). Another device or app may be using your connection.`;
    }
    if (code === 404) return `The provider does not have this video (${what}).`;
    return `The provider answered with an error (${what}).`;
  }
  if (/timed out|Connection refused|Network is unreachable|No route to host|Name or service not known|Temporary failure in name resolution/i.test(stderr)) {
    return 'The server could not reach the provider.';
  }
  return fallback;
}

export class HlsError extends Error {
  constructor(
    readonly statusCode: number,
    message: string,
  ) {
    super(message);
  }
}

interface Run {
  id: number;
  proc: ChildProcess;
  start: number;
  exited: boolean;
  exitCode: number | null;
  paused: boolean;
  completed: Map<number, string>;
  /** segments deleted to save disk (behind playback): still in the run's playlist, but gone */
  pruned: Set<number>;
  lease: Lease;
  /** subtitle track index -> WebVTT file this run writes */
  subs: Map<number, string>;
  /** the video encoder of this run (full transcodes) */
  video: VideoEncoder;
  /** FFmpeg's error output, when it failed */
  error: string;
}

/** The video encoder of a full transcode session, and where to report that it failed. */
export interface SessionEncoder {
  video: VideoEncoder;
  failed: (video: VideoEncoder, error: string) => void;
}

/** A text subtitle track carried as an HLS rendition: its source index (0:s:N) and display attributes. */
export interface SubtitleRendition {
  index: number;
  name: string;
  language: string | null;
}

/** Slots on either side of a subtitle segment whose cues it also carries (cuts land on keyframes, so players' slot times are approximate). */
const SUB_MARGIN = 1;
/**
 * With subtitles, a run that starts at a seek begins this many slots earlier. Input seeking skips
 * every packet before the seek point, and a subtitle cue is one packet at its start time: a cue
 * that began a few seconds before the slot (and is still on screen) would never be read. One slot
 * (6 s) of lead keeps those; it costs one extra segment of work before the requested one.
 */
const SUB_LEAD = 1;

abstract class Session {
  lastAccess = Date.now();
  closed = false;
  /** how long without requests before the session is reaped */
  readonly idleMs: number = IDLE_MS;
  constructor(readonly dir: string) {}
  touch(): void {
    this.lastAccess = Date.now();
  }
  abstract close(): void;
}

function spawnFfmpeg(args: string[], onError: (msg: string) => void, stdin?: Readable): ChildProcess {
  const proc = spawn('ffmpeg', args, { stdio: [stdin ? 'pipe' : 'ignore', 'ignore', 'pipe'], env: ffmpegEnv() });
  let err = '';
  proc.stderr?.on('data', (d: Buffer) => {
    if (err.length < 4000) err += d;
  });
  proc.on('close', (code, signal) => {
    if (code && signal !== 'SIGKILL' && err.trim()) onError(err.trim());
  });
  proc.on('error', () => onError('ffmpeg could not be started'));
  if (stdin && proc.stdin) {
    proc.stdin.on('error', () => undefined);
    stdin.on('error', () => proc.stdin?.end());
    stdin.pipe(proc.stdin);
  }
  return proc;
}

/** Live/timeshift: ffmpeg reads MPEG-TS from a stream (fan-out or direct) or a URL, and owns the playlist. */
export class StreamHlsSession extends Session {
  private proc!: ChildProcess;
  private exited = false;
  /** the encoder of the current FFmpeg process */
  video: VideoEncoder;

  constructor(
    dir: string,
    input: { stream: Readable } | { url: string },
    pipeline: HlsPipeline,
    mode: 'live' | 'event',
    private readonly lease: Lease | null,
    onError: (msg: string) => void,
    audioCodec: string | null = null,
    /** source audio track to map (PB-3) */
    audioIndex: number | null = null,
    /** full transcode: the video encoder (default libx264) */
    private readonly encoder: SessionEncoder | null = null,
  ) {
    super(dir);
    this.video = encoder?.video ?? SOFTWARE;
    const start = (video: VideoEncoder) => {
      const args = buildHlsArgs({
        input: 'stream' in input ? 'pipe:0' : input.url, pipeline, dir, run: 0,
        segmentSeconds: LIVE_SEGMENT_SECONDS, mode, audioCodec, audioIndex, video,
      });
      let error = '';
      const proc = spawnFfmpeg(args, (msg) => ((error = msg), onError(msg)), 'stream' in input ? input.stream : undefined);
      this.proc = proc;
      this.video = video;
      proc.on('close', (code, signal) => {
        // a hardware encoder that failed before the first segment: the same input again on libx264
        if (video.method !== 'software' && !this.closed && code !== 0 && signal !== 'SIGKILL' && !this.wroteSegment()) {
          this.encoder?.failed(video, error || `ffmpeg exited with code ${code}`);
          if ('stream' in input) input.stream.unpipe();
          start(SOFTWARE);
          return;
        }
        this.exited = true;
        this.lease?.release();
        if ('stream' in input) input.stream.destroy();
      });
    };
    start(this.video);
  }

  private wroteSegment(): boolean {
    try {
      return readFileSync(path.join(this.dir, runPlaylist(0)), 'utf8').includes('#EXTINF');
    } catch {
      return false;
    }
  }

  async playlist(): Promise<string> {
    const file = path.join(this.dir, runPlaylist(0));
    const deadline = Date.now() + WAIT_MS;
    for (;;) {
      const text = await readFile(file, 'utf8').catch(() => '');
      if (text.includes('#EXTINF')) return text;
      if (this.exited || this.closed) throw new HlsError(502, 'The stream could not be started');
      if (Date.now() > deadline) throw new HlsError(504, 'The stream took too long to start');
      await sleep(200);
    }
  }

  async file(name: string): Promise<string[]> {
    const p = path.join(this.dir, name);
    if (!existsSync(p)) throw new HlsError(404, 'Segment not available');
    return [p];
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.proc.kill('SIGKILL');
    this.lease?.release();
    void rm(this.dir, { recursive: true, force: true });
  }
}

export class VodHlsSession extends Session {
  override readonly idleMs = VOD_IDLE_MS;
  private run: Run | null = null;
  private runCounter = 0;
  private lastRequested = 0;
  /** the slot last handed out (a request for the next one is playback going on, not a seek) */
  private lastServed = -1;
  private readonly count: number;
  private readonly throttle: NodeJS.Timeout;
  /** gathered subtitle cues per track, across runs */
  private readonly cues = new Map<number, Map<string, Cue>>();
  /** slots whose subtitle cues (with SUB_MARGIN) are all gathered */
  private readonly subsReady = new Set<number>();
  /** a run with subtitle outputs failed before writing anything: play on without subtitles */
  private subsFailed = false;
  /** a run on the hardware encoder failed before writing anything: play on with libx264 */
  private hwFailed = false;

  /** the encoder new runs of this session use */
  get video(): VideoEncoder {
    return this.hwFailed || !this.encoder ? SOFTWARE : this.encoder.video;
  }

  constructor(
    dir: string,
    private readonly url: () => string,
    private readonly pipeline: HlsPipeline,
    readonly duration: number,
    private readonly acquire: () => Lease,
    private readonly onError: (msg: string) => void,
    private readonly audioCodec: string | null = null,
    /** each newly completed segment (thumbnails read these local files; see thumbs.ts) */
    private readonly onSegment?: (seg: { init: string; file: string; start: number; end: number }) => void,
    /** source audio track to map, and text subtitle tracks to carry (PB-3) */
    private readonly tracks: { audio: number | null; subtitles: SubtitleRendition[] } = { audio: null, subtitles: [] },
    /** full transcode: the video encoder (default libx264) */
    private readonly encoder: SessionEncoder | null = null,
  ) {
    super(dir);
    this.count = Math.max(1, Math.ceil(duration / SEGMENT_SECONDS));
    this.throttle = setInterval(() => this.regulate(), 1000);
    this.throttle.unref();
  }

  playlist(): string {
    const lines = [
      '#EXTM3U', '#EXT-X-VERSION:7', `#EXT-X-TARGETDURATION:${SEGMENT_SECONDS * 2}`, '#EXT-X-MEDIA-SEQUENCE:0',
      '#EXT-X-PLAYLIST-TYPE:VOD', '#EXT-X-INDEPENDENT-SEGMENTS', '#EXT-X-MAP:URI="init.mp4"',
    ];
    for (let i = 0; i < this.count; i++) {
      const d = i === this.count - 1 ? this.duration - i * SEGMENT_SECONDS : SEGMENT_SECONDS;
      lines.push(`#EXTINF:${d.toFixed(3)},`, `seg/${i}.m4s`);
    }
    lines.push('#EXT-X-ENDLIST', '');
    return lines.join('\n');
  }

  /** Master playlist: the media playlist plus the text subtitle tracks as WebVTT renditions. */
  masterPlaylist(): string {
    this.touch();
    const q = (v: string) => v.replace(/["\r\n]/g, "'");
    const lines = ['#EXTM3U', '#EXT-X-VERSION:7', '#EXT-X-INDEPENDENT-SEGMENTS'];
    for (const s of this.tracks.subtitles) {
      const lang = s.language ? `,LANGUAGE="${q(s.language)}"` : '';
      lines.push(`#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="${q(s.name)}"${lang},DEFAULT=NO,AUTOSELECT=NO,URI="subs/${s.index}.m3u8"`);
    }
    lines.push(`#EXT-X-STREAM-INF:BANDWIDTH=4000000${this.tracks.subtitles.length ? ',SUBTITLES="subs"' : ''}`, 'index.m3u8', '');
    return lines.join('\n');
  }

  private subtitle(k: number): SubtitleRendition {
    const s = this.tracks.subtitles.find((t) => t.index === k);
    if (!s) throw new HlsError(404, 'Subtitle track not available');
    return s;
  }

  /** A subtitle track's media playlist: the same slots as the video. */
  subtitlePlaylist(k: number): string {
    this.touch();
    this.subtitle(k);
    const lines = ['#EXTM3U', '#EXT-X-VERSION:3', `#EXT-X-TARGETDURATION:${SEGMENT_SECONDS}`, '#EXT-X-MEDIA-SEQUENCE:0', '#EXT-X-PLAYLIST-TYPE:VOD'];
    for (let i = 0; i < this.count; i++) {
      const d = i === this.count - 1 ? this.duration - i * SEGMENT_SECONDS : SEGMENT_SECONDS;
      lines.push(`#EXTINF:${d.toFixed(3)},`, `${k}/${i}.vtt`);
    }
    lines.push('#EXT-X-ENDLIST', '');
    return lines.join('\n');
  }

  /**
   * WebVTT of subtitle track k around slot n. Waits until the run has read past the slot (video
   * requests start and move runs; this never does), or answers with what is known when no run is
   * going to get there.
   */
  async subtitleSegment(k: number, n: number): Promise<string> {
    this.touch();
    this.subtitle(k);
    if (!Number.isInteger(n) || n < 0 || n >= this.count) throw new HlsError(404, 'Segment not available');
    const deadline = Date.now() + WAIT_MS;
    for (;;) {
      const run = this.run;
      if (run) await this.refresh(run);
      if (this.subsReady.has(n) || this.subsFailed || this.closed) break;
      // the current run started after this slot, or will not get there soon: answer with what is known
      if (run && (n < run.start || n > this.maxCompleted(run) + LOOKAHEAD + PAUSE_AHEAD)) break;
      if (run?.exited || Date.now() > deadline) break;
      await sleep(150);
    }
    const from = (n - SUB_MARGIN) * SEGMENT_SECONDS;
    const to = (n + 1 + SUB_MARGIN) * SEGMENT_SECONDS;
    return formatVtt([...(this.cues.get(k)?.values() ?? [])].filter((c) => c.end > from && c.start < to));
  }

  /** Where a run that has to deliver slot n starts: a little earlier when it also writes subtitles (SUB_LEAD). */
  private runStartFor(n: number): number {
    return this.tracks.subtitles.length && !this.subsFailed ? Math.max(0, n - SUB_LEAD) : n;
  }

  /**
   * @param seekAt where FFmpeg starts reading (s); default the slot's start. Stream-copied video
   * can only start on a keyframe, so a run started at slot*6 begins at the keyframe before it.
   */
  private startRun(start: number, seekAt = start * SEGMENT_SECONDS): Run {
    this.stopRun();
    const lease = this.acquire();
    const id = ++this.runCounter;
    const subs = new Map<number, string>(this.subsFailed ? [] : this.tracks.subtitles.map((s) => [s.index, path.join(this.dir, `subs_r${id}_${s.index}.vtt`)]));
    const video = this.video;
    const args = buildHlsArgs({
      input: this.url(), pipeline: this.pipeline, dir: this.dir, run: id, segmentSeconds: SEGMENT_SECONDS,
      mode: 'vod', seek: seekAt, startNumber: start, audioCodec: this.audioCodec,
      audioIndex: this.tracks.audio, subtitles: [...subs].map(([index, file]) => ({ index, file })), video,
    });
    const proc = spawnFfmpeg(args, (msg) => {
      run.error = msg;
      this.onError(msg);
    });
    const run: Run = { id, proc, start, exited: false, exitCode: null, paused: false, completed: new Map(), pruned: new Set(), lease, subs, video, error: '' };
    proc.on('close', (code) => {
      run.exited = true;
      run.exitCode = code;
      lease.release();
    });
    this.run = run;
    return run;
  }

  /**
   * Where a new run has to start so that it carries on seamlessly after slot `prev` of `run`
   * (which the player already has), or null when that can't be told: then the run starts at the
   * next slot as for a seek.
   *
   * Copied video is cut on keyframes, so slot `prev` really ends on the keyframe after its slot
   * time, and a run started at the next slot's time would begin at the keyframe before it: up to
   * a GOP of picture and sound the player already played. Safari's own HLS player (iPhone, iPad)
   * plays that sound again, and from then on it lags the picture. Started at the exact end of
   * `prev` (a keyframe), the new run's first segment begins where the last one stopped. Full
   * transcodes put keyframes on the slot times themselves and splice cleanly already.
   */
  private async spliceAt(run: Run, prev: number): Promise<number | null> {
    if (this.pipeline === 'transcode') return null;
    const file = run.completed.get(prev);
    if (!file || run.pruned.has(prev)) return null;
    const end = await mediaEnd(path.join(this.dir, runInit(run.id)), path.join(this.dir, file));
    // a hair past the end, so the input seek lands on that keyframe and not the one before
    return end === null ? null : end + SPLICE_EPSILON;
  }

  private stopRun(): void {
    const run = this.run;
    if (!run) return;
    this.run = null;
    run.proc.kill('SIGKILL');
    run.lease.release();
    // its subtitle files stay until the session closes: gather what they hold now
    void this.gatherCues(run);
    const files = [runPlaylist(run.id), runInit(run.id), ...run.completed.values()];
    void Promise.all(files.map((f) => unlink(path.join(this.dir, f)).catch(() => undefined)));
  }

  /**
   * A run that carried subtitles failed before writing a segment (a subtitle track FFmpeg could
   * not convert, say): start it again without them, so the video still plays. The new run, or null.
   */
  private retryWithoutSubs(run: Run): Run | null {
    if (!run.exited || run.exitCode === 0 || run.completed.size || !run.subs.size || this.subsFailed || this.run !== run) return null;
    this.subsFailed = true;
    return this.startRun(run.start);
  }

  /**
   * A run on a hardware encoder failed before writing a segment: start it again on libx264 (for
   * the rest of the session) and report the encoder. The new run, or null.
   */
  private retryWithoutHw(run: Run): Run | null {
    if (!run.exited || run.exitCode === 0 || run.completed.size || run.video.method === 'software' || this.hwFailed || this.run !== run) return null;
    this.hwFailed = true;
    this.encoder?.failed(run.video, run.error || `ffmpeg exited with code ${run.exitCode}`);
    return this.startRun(run.start);
  }

  private async gatherCues(run: Run, complete = false): Promise<void> {
    for (const [k, file] of run.subs) {
      const text = await readFile(file, 'utf8').catch(() => '');
      if (!text) continue;
      let store = this.cues.get(k);
      if (!store) this.cues.set(k, (store = new Map()));
      for (const c of parseVtt(text, complete)) store.set(cueKey(c), c);
    }
  }

  private async refresh(run: Run): Promise<void> {
    const exited = run.exited;
    const text = await readFile(path.join(this.dir, runPlaylist(run.id)), 'utf8').catch(() => '');
    const done = completedSegments(text, run.id);
    if (run.subs.size) {
      // read after the playlist: the cues up to where the segments got are in the files by now
      await this.gatherCues(run, exited);
      // a slot's cues (with the margin) are all read once the run wrote segments past it, or finished
      const top = exited && run.exitCode === 0 ? this.count + SUB_MARGIN : Math.max(run.start - 1, ...done);
      for (let m = run.start; m < top - SUB_MARGIN && m < this.count; m++) this.subsReady.add(m);
    }
    for (const n of done) {
      if (run.completed.has(n) || run.pruned.has(n)) continue;
      run.completed.set(n, runSegment(run.id, n));
      if (this.onSegment && this.run === run) {
        const files = { init: path.join(this.dir, runInit(run.id)), file: path.join(this.dir, runSegment(run.id, n)) };
        try {
          this.onSegment({ ...files, start: n * SEGMENT_SECONDS, end: Math.min(this.duration, (n + 1) * SEGMENT_SECONDS) });
        } catch {
          /* thumbnails never get in the way of playback */
        }
      }
    }
  }

  private maxCompleted(run: Run): number {
    let max = run.start - 1;
    for (const n of run.completed.keys()) max = Math.max(max, n);
    return max;
  }

  private setPaused(run: Run, paused: boolean): void {
    if (run.exited || run.paused === paused) return;
    run.proc.kill(paused ? 'SIGSTOP' : 'SIGCONT');
    run.paused = paused;
  }

  private regulate(): void {
    const run = this.run;
    if (!run || run.exited) return;
    void this.refresh(run).then(() => {
      const ahead = this.maxCompleted(run) - this.lastRequested;
      if (ahead > PAUSE_AHEAD) this.setPaused(run, true);
      else if (ahead < RESUME_AHEAD) this.setPaused(run, false);
      for (const [n, file] of run.completed) {
        if (n < this.lastRequested - KEEP_BEHIND) {
          run.completed.delete(n);
          run.pruned.add(n);
          void unlink(path.join(this.dir, file)).catch(() => undefined);
        }
      }
    });
  }

  async init(): Promise<string[]> {
    this.touch();
    let run = this.run;
    // a run that failed before writing anything (the provider refused or dropped it, say) is not the
    // answer for good: every request for the init starts it once more, so a retry can succeed
    if (!run || (run.exited && run.exitCode !== 0 && !run.completed.size)) run = this.startRun(this.runStartFor(run ? run.start : this.lastRequested));
    const deadline = Date.now() + WAIT_MS;
    for (;;) {
      await this.refresh(run);
      const file = path.join(this.dir, runInit(run.id));
      if (run.completed.size && (await stat(file).catch(() => null))?.size) return [file];
      const retry: Run | null = this.retryWithoutHw(run) ?? this.retryWithoutSubs(run);
      if (retry) {
        run = retry;
        continue;
      }
      if (run.exited) throw new HlsError(502, ffmpegFailure(run.error, 'The video could not be prepared'));
      if (Date.now() > deadline) throw new HlsError(504, 'The video took too long to prepare');
      await sleep(150);
    }
  }

  /** Files that make up virtual segment n (the last slot also carries any trailing remainder). */
  async segment(n: number): Promise<string[]> {
    this.touch();
    if (!Number.isInteger(n) || n < 0 || n >= this.count) throw new HlsError(404, 'Segment not available');
    this.lastRequested = n;
    const last = n === this.count - 1;
    let run = this.run;
    if (run) await this.refresh(run);
    // a pruned slot is gone from this run: another viewer of the same title went far ahead of it
    const reachable = run && !run.exited && n >= run.start && !run.pruned.has(n) && n <= this.maxCompleted(run) + 1 + LOOKAHEAD;
    if (!run || (!run.completed.has(n) && !reachable)) {
      // playback going on into a new run (the old one was paused too long, or pruned): start it
      // exactly where the slot before ended, or the player gets that stretch twice
      const at = run && this.lastServed === n - 1 ? await this.spliceAt(run, n - 1) : null;
      if (this.run !== run) throw new HlsError(409, 'Playback moved elsewhere');
      run = at === null ? this.startRun(this.runStartFor(n)) : this.startRun(n, at);
    }
    this.setPaused(run, false);
    const deadline = Date.now() + WAIT_MS;
    for (;;) {
      if (this.run !== run) throw new HlsError(409, 'Playback moved elsewhere');
      await this.refresh(run);
      if (!last && run.completed.has(n)) {
        this.lastServed = n;
        return [path.join(this.dir, run.completed.get(n)!)];
      }
      const retry: Run | null = this.retryWithoutHw(run) ?? this.retryWithoutSubs(run);
      if (retry) {
        run = retry;
        continue;
      }
      if (last && run.exited) {
        const tail = [...run.completed.entries()].filter(([k]) => k >= n).sort((a, b) => a[0] - b[0]);
        if (!tail.length) throw new HlsError(404, 'Segment not available');
        this.lastServed = n;
        return tail.map(([, f]) => path.join(this.dir, f));
      }
      if (run.exited && !run.completed.has(n)) {
        throw new HlsError(run.exitCode === 0 ? 404 : 502, run.exitCode === 0 ? 'Segment not available' : ffmpegFailure(run.error, 'The video could not be prepared'));
      }
      if (Date.now() > deadline) throw new HlsError(504, 'The video took too long to prepare');
      await sleep(150);
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.throttle);
    this.stopRun();
    void rm(this.dir, { recursive: true, force: true });
  }
}

/** Seconds added to a splice point: less than any GOP, more than timestamp rounding. */
const SPLICE_EPSILON = 0.05;

/** Parses ffprobe CSV packet lines ("pts,duration") into the time the last packet ends. */
export function packetsEnd(csv: string): number | null {
  let end: number | null = null;
  for (const line of csv.split('\n')) {
    if (!line.trim()) continue;
    const [pts, dur] = line.split(',').map(Number);
    if (pts === undefined || !Number.isFinite(pts)) continue;
    const e = pts + (Number.isFinite(dur) ? dur! : 0);
    if (end === null || e > end) end = e;
  }
  return end;
}

/** Media time where a fMP4 segment's video (or, without video, its audio) ends; null if unknown. */
async function mediaEnd(init: string, segment: string): Promise<number | null> {
  const probe = (stream: string) =>
    new Promise<string>((resolve) => {
      const proc = spawn('ffprobe', ['-v', 'error', '-select_streams', stream, '-show_entries', 'packet=pts_time,duration_time', '-of', 'csv=p=0', '-i', `concat:${init}|${segment}`], {
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      let out = '';
      const timer = setTimeout(() => proc.kill('SIGKILL'), 10_000);
      proc.stdout.on('data', (d: Buffer) => (out += d.toString()));
      proc.on('error', () => resolve(''));
      proc.on('close', () => (clearTimeout(timer), resolve(out)));
    });
  return packetsEnd(await probe('v:0')) ?? packetsEnd(await probe('a:0'));
}

/** Keyed registry with idle reaping. */
export class HlsSessions {
  private readonly sessions = new Map<string, Session>();
  private readonly pending = new Map<string, Promise<Session>>();
  /** sessions being created when closeWhere() matched them: closed as soon as they exist */
  private readonly cancelled = new Set<string>();
  private readonly reaper: NodeJS.Timeout;
  private readonly root: Promise<string>;

  constructor(baseDir: string = path.join(os.tmpdir(), 'anycast-hls')) {
    this.root = mkdir(baseDir, { recursive: true }).then(() => baseDir);
    this.reaper = setInterval(() => this.reap(), 5000);
    this.reaper.unref();
  }

  /** sessions (FFmpeg conversions) open now */
  get size(): number {
    return this.sessions.size;
  }

  get<T extends Session>(key: string): T | undefined {
    const s = this.sessions.get(key);
    if (s?.closed) {
      this.sessions.delete(key);
      return undefined;
    }
    s?.touch();
    return s as T | undefined;
  }

  /** Returns the live session for `key`, creating it once even under concurrent requests. */
  async getOrCreate<T extends Session>(key: string, make: (dir: string) => Promise<T> | T): Promise<T> {
    const existing = this.get<T>(key);
    if (existing) return existing;
    let pending = this.pending.get(key) as Promise<T> | undefined;
    if (!pending) {
      pending = (async () => {
        const dir = await mkdtemp(path.join(await this.root, 'session-'));
        try {
          const s = await make(dir);
          if (this.cancelled.has(key)) {
            // stopped (a track switch, zapping) while it started: it must not keep the provider connection
            s.close();
            throw new HlsError(409, 'Playback moved elsewhere');
          }
          this.sessions.set(key, s);
          return s;
        } catch (err) {
          void rm(dir, { recursive: true, force: true });
          throw err;
        }
      })().finally(() => {
        this.pending.delete(key);
        this.cancelled.delete(key);
      });
      this.pending.set(key, pending);
    }
    return pending;
  }

  /** Closes every session whose key matches (e.g. all sessions of one provider connection), also ones still starting. */
  /** Marks the sessions whose key matches as in use (a player that plays from its own buffer). */
  touchWhere(match: (key: string) => boolean): void {
    for (const [key, s] of this.sessions) if (match(key)) s.touch();
  }

  closeWhere(match: (key: string) => boolean): void {
    for (const [key, s] of this.sessions) {
      if (!match(key)) continue;
      s.close();
      this.sessions.delete(key);
    }
    for (const key of this.pending.keys()) if (match(key)) this.cancelled.add(key);
  }

  private reap(): void {
    const now = Date.now();
    for (const [key, s] of this.sessions) {
      if (s.closed || now - s.lastAccess > s.idleMs) {
        s.close();
        this.sessions.delete(key);
      }
    }
  }

  closeAll(): void {
    clearInterval(this.reaper);
    for (const s of this.sessions.values()) s.close();
    this.sessions.clear();
  }
}
