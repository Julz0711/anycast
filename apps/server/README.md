# AnyCast server

The Node server behind the AnyCast web app. It syncs one Xtream Codes subscription into SQLite,
serves the `/api` routes described in `packages/shared/src/api.ts`, proxies and adapts streams with
FFmpeg, and serves the built PWA.

## Requirements

- Node 22 and pnpm
- `ffmpeg` and `ffprobe` on the `PATH`

## Configuration

Copy `.env.example` (repo root) to `.env` and fill it in. The server reads `.env` from the
working directory and from the repo root.

| Variable | Meaning |
| --- | --- |
| `XTREAM_URL`, `XTREAM_USERNAME`, `XTREAM_PASSWORD` | Optional: your provider login. An admin can enter it in the app instead (`PUT /api/provider`, Settings › Provider). Stored encrypted (AES-256-GCM) in the database; the password is never sent to clients or written to logs. The `.env` values are applied on the first start and whenever they change; a login entered in the app is kept while `.env` stays the same. |
| `ANYCAST_SECRET` | 16+ random characters. The key for encrypting the provider login. Don't change it later. |
| `ANYCAST_ADMIN_USER`, `ANYCAST_ADMIN_PASSWORD` | Creates the first account on first start (only when no account exists yet). |
| `PORT` (8787), `HOST` (0.0.0.0) | Where the server listens. |
| `DATA_DIR` (`./data`) | Where the SQLite database lives. |
| `BUFFER_DIR` (`./buffer`) | Where the rolling live buffer keeps its segments. |
| `BUFFER_MAX_HOURS_PER_CHANNEL` (2), `BUFFER_MAX_GB` (20) | Buffer caps. The oldest segments are evicted first. |
| `BUFFER_GRACE_MINUTES` (10) | Keep recording this long after the last viewer leaves. |
| `BUFFER_ENABLED` (on) | Set to `0` to turn the rolling buffer off. |
| `THUMBS_MAX_GB` (2) | Cap for the scrub thumbnail cache in `DATA_DIR/thumbs`. Least recently used titles are removed first. |
| `WEB_DIST` | The built web app. Defaults to `apps/web/dist` if that folder exists. Any unknown non-API path gets `index.html`. |
| `TRUST_PROXY` | `true` (or `1`) behind one reverse proxy that sets `X-Forwarded-*` (e.g. Nginx Proxy Manager); a number for that many proxies in a row, or the proxies' addresses/CIDRs. Only the nearest proxies are trusted, so a client can't fake its address. |
| `ANYCAST_PASSWORD_OUTSIDE` | Default off: a password signs in only from private, Tailscale and loopback addresses; from the internet a device signs in with a code a signed-in device approves. `true` allows passwords from anywhere. See docs/internet.md. |
| `PROVIDER_PROXY` | Optional HTTP proxy for provider traffic only (API, guide, streams via fetch and FFmpeg, provider artwork), e.g. a Gluetun VPN container: `http://gluetun:8888`. Everything else stays direct. If the proxy is down, provider requests fail rather than go around it. See docs/vpn.md. |
| `LOG_LEVEL` | Pino level (`info` by default). |

## Run

```sh
pnpm install
pnpm --filter @anycast/server dev     # watch mode
pnpm --filter @anycast/server start   # plain start
```

On start, the server stores the provider login and creates the admin account if needed. It then
syncs the catalog if the last sync is older than 12 hours, and the EPG if it is older than 1 hour.
The app stays usable during a sync. `POST /api/source/sync` starts a sync right away.

To try it without a real provider, start the mock in another terminal (`pnpm mock`, which listens
on port 8899 with user and password `test`). Then point `XTREAM_URL` at `http://127.0.0.1:8899`.

## Doctor

```sh
pnpm run doctor              # human-readable report
pnpm run doctor -- --json    # machine-readable
pnpm run doctor -- --samples 4 # probe 4 random live channels (default 8), plus 5 movies and 3 episodes
pnpm run doctor -- --no-streams # skip ffprobe sampling and the timeshift test
```

The doctor talks to your provider directly, using the `XTREAM_*` values from `.env`. Its report
covers:

- the account and connections
- the timezone
- catalog sizes and the detected countries and languages
- archive coverage
- EPG coverage
- stream formats
- one timeshift test

All output goes through a central redactor, so the report contains no credentials, hostnames or
URLs. If the provider rejects the login, the doctor exits with code 2.

## Tests

```sh
pnpm --filter @anycast/server typecheck
pnpm --filter @anycast/server test
```

The integration tests start `tools/mock-xtream` in-process. They also use a small fixture panel in
`test/fixtures` that has 50k items and real-panel quirks.

```sh
pnpm --filter @anycast/server test:perf   # opt-in, a few minutes
```

The scale suite (`test/perf`) runs the mock with its `huge` catalog (~195k items, shaped like a big
real panel) and the server as separate processes, then reports and checks: the first catalog and
EPG sync, the server's peak and idle memory, search p95 over a set of queries (down to one-letter
prefixes), list pages (also deep ones and with most of the catalog hidden), categories and the
guide. The default suite keeps a smaller version of these checks on the 50k item fixture panel.

`pnpm run perf` (at the root) is the fuller benchmark: the mock's `real` size (the `huge` catalog
plus a ~4,000 channel guide), sync time per phase, memory, request latency with hide rules and the
adult lock, latency during a re-sync and the web bundle. Results and what was tuned:
[docs/performance.md](../../docs/performance.md).

What keeps it there:

- The big lists (`get_live_streams`, `get_vod_streams`, `get_series`) are parsed as a stream, one
  item at a time (`xtream/jsonstream.ts`), so a 100+ MB movie list never sits in memory whole.
- Search ranks at most 600 visible matches per kind and returns 40 per kind, names that start with
  the query first, so one-letter prefixes cost the same as whole words.
- The list indexes carry the hide-rule columns (country, language, category, has-guide), and
  pages order by exactly those columns, so filtered pages and counts are index walks.
- `channels.has_epg` is kept up to date after each sync, for `GET /api/live?hasEpg=1`.
- A sync writes in transactions of about 20 ms and lets requests run between them; search rows
  are written apart, a few thousand per transaction.

## Layout

```
src/
  main.ts, app.ts         entry point; buildApp(config) for tests
  config.ts, crypto.ts    env config; AES-GCM, tokens
  redact.ts               the one credential redactor (logs, errors, doctor)
  db/                     SQLite schema and the migration runner (PRAGMA user_version)
  xtream/                 player_api client, zod schemas for messy panels, streaming XMLTV parser
  catalog/                sync (batched upserts + generation prune), tagger, read queries
  search.ts               FTS5 search (prefix tokens, folds diacritics)
  progress.ts             finished threshold, continue watching
  userdata.ts, events.ts  per-profile favorites/progress/preferences/hide rules, SSE bus
  lists.ts                per-profile ordered channel lists (they ignore hide rules on purpose)
  auth/users.ts           users (argon2), sessions (sha256 of token), profiles
  playback/               caps, ffprobe cache, pipeline choice, connection pool, live fan-out,
                          HLS sessions, timeline sources, PlaybackService
  routes/                 HTTP routes
  doctor/                 provider diagnostics
```

## Parental lock

Categories the tagger flags as adult (XXX / ADULT / 18+) follow each profile's mode
(`src/parental.ts`, routes in `routes/parental.ts`, contract in `packages/shared/src/parental.ts`):

- **Hidden** (default for every profile): the adult categories join the profile's hide rules, so
  every list, count, search, guide and items-by-id answer leaves them out. Play, timeline, series
  detail and artwork answer `403 {error: 'adult_locked', mode: 'hidden'}`.
- **Locked**: categories are listed with `locked: true`; their items come back as placeholders
  (`name: 'Locked'`, no artwork, plot or guide titles, `locked: true`) and never match a search.
  Play and detail routes answer `403 adult_locked` until the device unlocks.
- **Shown**: no restriction.

The PIN (4–6 digits) is an argon2 hash in the `parental` table and never leaves the server. The
first PIN needs the account password; changing it needs the current PIN or the password; admins can
reset a profile (`POST /api/adult/reset`: no PIN, mode Hidden). Loosening the mode or lengthening
the unlock needs the PIN. `POST /api/adult/unlock` sets an httpOnly session cookie
(`anycast_unlock_<profile>`, no Max-Age, so it ends with the browser) whose token the server maps
to the sign-in session and profile until the profile's unlock duration (default 30 min) runs out;
`POST /api/adult/lock`, a PIN change or a restart end it sooner. Wrong PINs and passwords count
per profile: 5 per 10 minutes, then `429 pin_locked_out` with `lockedOutUntil`. Unlocked adult
artwork URLs carry `?profile=` because `<img>` requests send no profile header.

## Playback notes

- **Stream URLs** are AnyCast paths under `/api/stream/...` and need the session cookie. Provider
  URLs never reach the client. Artwork goes through `/api/art/...`.
- **Pipeline choice** is `choosePipeline(probe, caps)`. The client sends its capabilities in the
  `x-anycast-caps` header or the `caps` query parameter, as `{hls, mse, codecs}`. The server uses:
  - **file passthrough** for MP4 H.264/AAC
  - **raw TS** for live H.264/AAC when the client has MSE
  - **HLS** (fMP4) with stream copy otherwise, with AAC audio when the client can't decode the
    audio, and with libx264 when it can't decode the video
- **Connections:** viewers of the same live channel (or the same movie or episode) share one
  upstream connection. Each app instance sends `x-anycast-client` (and a `x-anycast-device` label)
  with its `/api/play/*` requests, and the server keeps one claim per client
  (`playback/claims.ts`). When a client asks for something new, its previous stream is released
  first: HLS sessions, raw TS viewers and direct VOD/timeshift streams are closed, and when
  connections are scarce (all in use) the old channel's buffer recording stops at once instead of
  holding the connection for the grace period. So zapping with `max_connections = 1` never holds
  two provider connections, and late requests of the old player get `409 {error: "taken_over"}`
  instead of reopening it. Streams are not prefetched.
- **Busy connection:** when other clients hold every connection, `/api/play/*` answers
  `409 {error: "connection_busy", message, holder: {profileName, channelName, device?}, canTakeOver: true}`.
  `POST /api/play/takeover` stops that playback and sends its client a `playback-stopped` event
  (`{reason: "taken-over", by}`); the client then asks for its stream again. `POST /api/play/stop`
  (the player closing) releases the client's connection right away. Without a holder to name (for
  example a client that sends no id), it is still `429 {error: "connection_limit", message}`.
  Panels keep counting a dropped connection for a moment, so "limit reached" from the panel right
  after a release is retried for up to about 3 s.
- **VOD seeking:** the playlist covers the whole duration from the start, in fixed 6 s slots.
  Asking for a slot the current FFmpeg run won't reach soon restarts FFmpeg at that slot (`-ss`).
  `-copyts` with `movflags=+frag_discont` keeps each segment's real media time. Runs that get far
  ahead of playback are paused. A session ends after 60 s without requests.
- **Timeline:** ranges come from `TimelineSource`s: the provider archive and the rolling buffer.
  Where both cover a moment the buffer wins. Gaps carry a structured `cause` (`{code, at?}`, e.g.
  `{code: 'no_archive', at}`, `{code: 'dropped'}`, `{code: 'idle'}`) plus the same text formatted
  in the server's time zone (`This channel has no archive before 21:03`). Clients format the cause
  with `describeGap` from `@anycast/shared`, so times show in the viewer's time zone. Asking for a
  time inside a gap answers `422 {error: 'gap', message, cause}`.
- **Provider time zone:** the provider's `server_info.timezone` (e.g. `Europe/Amsterdam`) is used
  for timeshift start times (`YYYY-MM-DD:HH-MM`) and for XMLTV times written without an offset;
  the server's own time zone never enters. An unknown or invalid zone falls back to UTC.
- **Rolling buffer** (`playback/buffer.ts`): while a live channel is watched, a recorder taps the
  channel's fan-out (no second provider connection) and runs `ffmpeg -c copy -copyts -f segment`
  into `BUFFER_DIR/<channel>/<run>/<seq>.ts`. Each finished segment is indexed in SQLite
  (`buffer_segments`) with its wall-clock span (PTS anchored to the clock as segments complete).
  Recording continues for the grace period after the last viewer leaves, unless the connection is
  needed for something else (then it stops right away). Pinned channels
  (`PUT /api/buffer/pins`, admins only) record all the time; at most `max_connections - 1` can be
  pinned (`409 pin_limit` otherwise, with a message meant to be shown as is), so with one
  connection nothing can be pinned and the web app says why instead of showing the toggle.
  `GET /api/play/live/:id/at` serves buffered times as a growing EVENT playlist of the recorded
  TS segments (or through FFmpeg when the client needs other codecs). On start the index is checked
  against the disk: unmatched rows and files are removed. `GET /api/buffer/status` reports it all.
- **Scrub thumbnails** (`playback/thumbs.ts`): built only from what is already streamed for playback,
  so they never take a provider connection. When a VOD HLS session finishes a segment, the segment
  is hard-linked (playback can delete its copy as usual) and a serial FFmpeg job at the lowest CPU
  priority keeps the first frame at or after each 10 s mark in it (with `-copyts`, so frame times are
  playback positions), 160 px wide. `GET /api/thumbs/:kind/:id` lists the tiles; they are packed into
  10 × 10 sprite sheets (`.../sheet/:n.jpg`, built on request, URLs versioned by tile count). Parts
  nobody played have no tiles yet, and nothing is decoded again for parts that have them. Titles
  played as a direct MP4 file (passthrough) get none: the browser reads that file in byte ranges
  straight from the provider, and there is no second connection to spare for a separate pass. The
  cache lives in `DATA_DIR/thumbs` (`THUMBS_MAX_GB`), whole titles evicted least recently used first.
