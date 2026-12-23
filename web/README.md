# Moosic web

A Spotify-like player and editor for the local Moosic library. FastAPI backend,
one static page (vanilla JS/CSS), HTTP Range streaming. The **master list and
playlists are editable from the web**. An optional idle timer checkpoints
changes in the private data repo.

```
browser
  │  https://music.maxwe.me            ──Vercel rewrite──┐
  │  https://agentmaxxer.tail6ca935.ts.net/music          │ (Tailscale Funnel)
  ▼                                                       │
127.0.0.1:8740  moosic.service (systemd)  ◀───────────────┘
  │  reads/writes  $MOOSIC_DATA (~/Projects/Music)
  │      master.json · playlists/*.json
  └── streams      $MOOSIC_DATA/assets -> /mnt/archive-new/moosic/library
```

## Layout

| Path | Purpose |
|---|---|
| `app.py` | FastAPI: library/playlist/song CRUD, streaming, commit, rate limiting |
| `../genre_lookup.py` | genre inference for new songs + a master-list audit CLI |
| `static/` | `index.html`, `app.js`, `mosaic.js`, `style.css`, `sw.js` (PWA/offline cache) |
| `scripts/run.sh` | loads `.env`, execs uvicorn |
| `scripts/install-service.sh` | installs `/etc/systemd/system/moosic.service` (sets `HOME`, `MOOSIC_DATA`, `MOOSIC_ROOT_PATH`) |
| `deploy/vercel.json` | rewrite config for `music.maxwe.me` (already deployed) |
| `.venv/` | fastapi + uvicorn (gitignored) |

Config (environment, or `.env`):

| Var | Default | Meaning |
|---|---|---|
| `MOOSIC_DATA` | `~/Projects/Music` | data repo root |
| `MOOSIC_HOST` / `MOOSIC_PORT` | `127.0.0.1` / `8740` | bind |
| `MOOSIC_ROOT_PATH` | *(empty)* | URL prefix to strip (e.g. `/music`) |
| `MOOSIC_WRITE_RPM` | `40` | per-client write requests/minute |
| `MOOSIC_COMMIT_INTERVAL` | `60` | global seconds between commits |
| `MOOSIC_AUTOCOMMIT` | `0` | opt in to automatic Git checkpoints after 30 idle minutes (requires the timer below) |
| `MOOSIC_DOWNLOAD_LIMIT` | `20` | max song downloads per window |
| `MOOSIC_DOWNLOAD_WINDOW` | `1800` | download window in seconds (30 min) |
| `MOOSIC_SEARCH_RPM` | `20` | max YouTube searches/minute per client |
| `MOOSIC_SUGGESTION_RPM` | `6` | max suggestion posts/minute per client |
| `MOOSIC_BOT_TOKEN` | *(empty)* | shared secret for the token-only nightly reviewer endpoints; unset disables them |
| `MOOSIC_ADMIN_KEY` | *(empty)* | secret pasted into the admin panel to mark this browser as verified; verified posts are trusted by Moosic Bot |
| `MOOSIC_ADMIN_SESSION_DAYS` | `30` | how long an admin verification cookie lasts |
| `MOOSIC_ADMIN_LOGIN_RPM` | `10` | max admin-key verification attempts/minute per client |
| `MOOSIC_GENRE_LOOKUP` | `1` | auto-categorize new songs (library + iTunes fallback); `0` disables |
| `MOOSIC_TOOL_PYTHON` | `../.venv/bin/python` | interpreter for the tool scripts (needs `ytmusicapi`) |
| `MOOSIC_LEVELED_CACHE` | `$XDG_CACHE_HOME/moosic/leveled` (or `~/.cache/moosic/leveled`) | disposable iOS playback copies; keep outside the library repo |

## API

Reads
- `GET /api/library` → `{count, genres, songs:[{id,title,artist,genre,duration,youtube_url,has_asset,has_cover}]}`
- `GET /api/playlists` · `GET /api/playlists/{slug}`
- `GET /api/stream/{song_id}` → MP3 with Range support (`206`); pass `leveled=1`,
  the track's `audio_revision` as `rev`, and `gain_db` as `gain` (two decimals)
  to request the iOS playback copy.
- `GET /api/cover/{song_id}` → JPEG album cover (`404` if none; the UI falls back to gradient art)
- `GET /api/download/{song_id}` → the MP3 as an attachment with a friendly filename
- `GET /api/export?scope=album|playlist|library&id=…` → ZIP of tagged MP3s + `.m3u`
- `GET /manifest.webmanifest` · `GET /sw.js` → PWA manifest and service worker
- `GET /api/status` → git state (`dirty`, `ahead`/`behind`, `last_commit`), commit
  cooldown, and `auto_commit` (`enabled`, `eligible_at` in Unix seconds or
  null, `last_error`, `push_pending`)
- `GET /api/suggestions?client_id=…` → threaded bugs/suggestions with replies and vote counts
- `GET /api/health`

Writes (public, rate-limited)
- `POST /api/playlists` · `PATCH /api/playlists/{slug}` · `DELETE /api/playlists/{slug}`
- `POST /api/songs` · `PATCH /api/songs/{song_id}` · `DELETE /api/songs/{song_id}`
  - retagging moves the audio file immediately so playback keeps working
  - changing a YouTube URL regenerates the id and rewrites playlist references
  - deleting a song also strips it from every playlist and drops its score, gain and tags
- `PUT /api/listen-scores/{song_id}` → move a song to the nearest attainable
  percentile (`{"listen_score": 80}`); returns `id`, the resulting `listen_score`,
  and a whole-library `listen_scores` map so clients can refresh affected rows.
- `PUT /api/volume/{song_id}` → set/clear a manual per-song gain
  (`{"gain_db": -4.5}` / `{"gain_db": null}`) or re-measure it with
  `{"auto": true}`
- `PUT /api/tags/{song_id}` → replace a song's free-form tags
  (`{"tags": ["study", "banger"]}`; `{"tags": []}` clears them). Optionally pass
  `expected_tags` to detect concurrent edits (`409`).
- `DELETE /api/tags?tag=study` → remove the tag from every song that has it.
  `DELETE /api/tags/{tag}` is kept for compatibility; use the query form for tags containing `/`.
- `POST /api/tags/bulk` → add one tag to up to 5,000 song IDs
  (`{"tag": "study", "song_ids": [...]}`); returns `updated`, `already_tagged`,
  `missing`, and `at_limit` counts.
- `POST /api/suggestions` → post `{kind: "bug"|"suggestion", text, author?}` or a reply (`parent_id`; `"todo"` is accepted as a legacy alias for `"bug"`)
- `PATCH /api/suggestions/{id}` → `{done: true|false}`; applies to the **whole thread**
- `POST /api/suggestions/{id}/vote` → `{value: 1|-1|0, client_id}` (one anonymous vote per client)
- `POST /api/songs/{song_id}/replace-match` → mark the current YouTube video as
  wrong (adds it to `bad_links.json`), pick the next-best match and re-download;
  works for already-downloaded songs and consumes the download quota.
- `POST /api/admin/add-album` → add every track of an album (by `browse_id`) and
  download as many as the quota allows.
- `POST /api/albums/download` → download missing tracks for a library album.
- `POST /api/commit` → `git add -A && git commit && git push` the data repo

Admin verification (browser cookie; not the bot token):
- `GET /api/admin/session` → `{configured, verified}` for this browser
- `POST /api/admin/verify` → `{key}`; sets a signed HttpOnly cookie on success
- `POST /api/admin/logout` → clears the cookie
- `POST /api/admin/suggestions/{id}/trust` → `{trusted: true|false}`; vouches for a whole thread (admin only) and requeues it for the bot

Bot-only endpoints (not for browsers; require `X-Moosic-Bot-Token`):
- `GET /api/bot/suggestions?limit=10` → open threads whose latest **human**
  activity is newer than the last bot review, with admin-verified threads first,
  then bugs, then oldest-first, plus `trusted` flags and content heuristics.
  Bot replies never count as human activity.
- `POST /api/bot/suggestions/{id}/review` → `{action: "fixed"|"answered"|"needs-info"|"rejected"|"duplicate", reply?, evidence?, run?, expected_human_activity?}`.
  `fixed`/`rejected`/`duplicate` resolve the thread; the other actions leave it
  open. A mismatched `expected_human_activity` returns `409` so a late human
  reply can never be silently closed. The same `run` retried is idempotent.
- `GET /api/bot/suggestions` is unavailable when `MOOSIC_BOT_TOKEN` is unset.

Thread records may carry `source: "human"|"bot"`, `trusted: true` on
admin-verified posts, a root-level `human_activity_at`, and a root-level
`bot_review` (`at`, `status`, `run`, `evidence`, `human_activity_at`). Public
writes set `source: "human"` and bump `human_activity_at`; creating a post or
reply with a valid admin cookie sets `trusted: true`. The bot token is the only
way to write a bot reply.

Albums
- `GET /api/albums` → library albums grouped by (album, artist) with counts.
- `GET /api/album-search?q=` · `GET /api/album-tracks?browse_id=` → YouTube Music
  album search / track listing (`albums.py`).

Search & add (public, rate-limited)
- `GET /api/search?q=<query>` → **song-first** YouTube Music results
  (`search_songs.py`): one entry per song, each with a single canonical
  `video_id`/`url`, album, duration and thumbnail, deduplicated by
  (artist, title). Songs already in the library are flagged `in_library`
  so the UI can't add them twice.
- `POST /api/admin/add` → add a chosen result to the master list and download
  it immediately (rejects duplicates by video id *or* song key).
- `POST /api/admin/refresh` → reconcile `assets/` with `master.json`
  (download missing, rename retagged, prune orphans to `_trash/`).
- `GET /api/admin/quota` → `{limit, used, remaining, window, reset_in}`.

The home **search bar** drives this: typing shows a live dropdown of closest
library matches plus a "Search YouTube Music" action; Enter opens a search page
with *In your library* and *Add from YouTube Music* sections.

**Download quota:** a global sliding window of **20 downloads / 30 min**
(`MOOSIC_DOWNLOAD_LIMIT` / `MOOSIC_DOWNLOAD_WINDOW`). Both add-and-download and
refresh consume it (refresh caps itself to the remaining quota); when exhausted
the API returns `429` with `Retry-After`. Only one download runs at a time
(concurrent requests get `409`). The counter lives in memory, so it resets when
`moosic.service` restarts.

All writes are validated (lengths, slug regex, id existence), capped (500
playlists, 2000 songs/playlist, 5000 master songs), guarded by a `flock`, and
written atomically. Writes are stored immediately in the working tree; the
optional idle timer checkpoints eligible changes to GitHub.

## Running

```bash
cd ~/Projects/Moosic/web
python3 -m venv .venv && .venv/bin/pip install -r requirements.txt
scripts/run.sh              # http://127.0.0.1:8740
scripts/install-service.sh  # boot service + restart
```

## Idle auto-commit (optional)

To enable unattended checkpoints, set `MOOSIC_AUTOCOMMIT=1` in `web/.env`, then run
`scripts/install-service.sh --with-auto-commit` from `web/`. The timer checks
about once per minute; the first observation of a changed set of files starts
a fresh 30-minute idle window. Disable with `MOOSIC_AUTOCOMMIT=0` or
`sudo systemctl disable --now moosic-auto-commit.timer`. Check the worker with
`journalctl -u moosic-auto-commit.service`. For non-systemd installs, you can
schedule `bash web/scripts/run-auto-commit.sh` yourself. `python3 auto_commit.py`
without `--execute` only reports status.

Use a dedicated `MOOSIC_DATA` Git checkout at its root with a branch tracking
the intended remote. Keep `.locks/` ignored; it contains the persisted timer
state and locks, not library data. The timer only stages the master list,
Listen Scores, gains, tags, rejected links, suggestions and valid playlist JSON
files—not audio, config, or other dirty files. It ignores outside edits when
measuring library inactivity. It won't commit with anything already staged,
during a Git operation, or while local HEAD differs from the known upstream.
Don't run external `git add`/commits concurrently with this timer. If a push
fails, the next run retries the same checkpoint; it will not pull, rebase, or
force-push. If a retry is blocked by divergence, inspect and sync manually.

## Library browsing

The Moosic logo opens All Songs. The **Playlists** dropdown next to the logo
opens and manages playlists. The cover mosaic has three square tile sizes from
whole-library Listen Scores: below 85% gets a 1×1 tile, 85% to below 96% gets
2×2, and 96% and up gets 3×3. Tiles meet edge to edge with square corners and
fill the available width; zoom your browser
out for smaller tiles and more columns. It starts with a new random order on
each refresh and rearranges tiles to fill the grid. When the available squares
can't fill a space, neutral trim fills it without changing song sizes. Use
**List view** for exact sort order. The library toolbar shows
matching tracks / total tracks, with **Tag shown songs** on the left and
**List view** on the right.
**Sort** and **Filters** open matching popups without moving the results. The
genre filter groups genres with fewer than five library tracks into **Misc**
without changing song metadata. Both layouts load the next batch when you scroll
three-quarters of the way through the current batch. **Tag shown songs** adds a tag
to the entire filtered result set after confirmation, including songs beyond
the currently rendered rows or tiles. Open **Queue** for the playback
timeline. With a mouse, move to the right edge to preview the queue. Click
inside it to keep it open. Scrolling doesn't pin it, so moving away still
dismisses the preview. Genre browsing is available through **Filters** rather
than the sidebar.
Open **Keyboard shortcuts** (the keyboard icon on mobile) in the top bar for
the key bindings and Stop gestures. Its neighbor **Bugs & Suggestions** opens
community posts and the **Listen on iPhone** guide.
Use the **Back to home** arrow at the far left of any other page to return to
All Songs.

## Admin panel

Go directly to [music.maxwe.me/admin](https://music.maxwe.me/admin) for the
"add music" workflow. At the top it
has an **Admin verification** block: paste `MOOSIC_ADMIN_KEY` there to verify
this browser. While verified, new suggestions/replies are marked `trusted`, and
each suggestion thread gets a **Trust for bot** control (a verified admin can
vouch for an existing thread, which also requeues it for the nightly bot).

1. Type a query (e.g. `NewJeans - Ditto` or just a title) and hit **Search**.
   The server runs `search_songs.py` (ytmusicapi + the batch linker's scoring)
   and returns ranked candidates, marking the recommended one **★ best**.
2. Click **Add & download** on a result. The server:
   - writes the song into `master.json` with a stable id and its asset path,
   - downloads it on the spot via `download_assets.py --only <id> --execute`
     (which also fetches its cover),
   - returns the song plus the download summary and updated quota.
3. **Refresh assets now** runs the full reconciler (up to the remaining quota).

Library changes from the admin panel land in the working tree. Searches are
rate-limited separately (`MOOSIC_SEARCH_RPM`)
so the YouTube Music API isn't hammered.

## Albums

Each song carries an auto-detected `album`. `detect_albums.py` fills them in
from YouTube Music (`--execute [--limit N] [--force]`). Album search appears on
the search page with an **Add album** button that adds every track and
downloads up to the quota.

## Album covers

The downloaded MP3s have no embedded art. Covers are scraped from the **iTunes
Search API** (the real release artwork, looked up by artist + album, then by
artist + title), falling back to the video's YouTube thumbnail (`i.ytimg.com`,
trying `maxresdefault` → `sddefault` → `hqdefault` → `mqdefault`) when iTunes
has no match. iTunes lookups are cached per album for the duration of a run, and
the chosen source is recorded per song as `cover_source` (`itunes`/`youtube`).
Files live at `assets/_covers/<safe-id>.jpg` (gitignored, on the HDD) with a
`cover` path recorded in `master.json`; `GET /api/cover/{id}` serves them and the
UI square-crops with `object-fit: cover`. Covers are regeneratable from the
master list, so they are not versioned.

```bash
cd ~/Projects/Moosic
python3 fetch_covers.py --execute                 # backfill missing covers
python3 fetch_covers.py --execute --force         # re-fetch everything
python3 fetch_covers.py --execute --force --kinds lyric_video,other  # target bad thumbs
python3 fetch_covers.py --execute --thumbnails-only                  # skip iTunes
```

`download_assets.py` — and therefore the admin **Refresh assets** button and the
add-and-download flow — also backfills missing covers. A missing cover degrades
to a deterministic gradient tile.

## Listen Score & custom sort

**Listen Score** is a song's percentile across the whole library, not across
the current playlist or filter. The lowest score is 0%, the highest is 100%,
and a one-song library shows 100%. Edit the score directly in its text box
(in the song menu for mosaic tiles). Enter a whole number from 0 to 100 and
press **Enter** to save or **Esc** to cancel. Leaving the field without saving
also discards the edit. The box shows the resulting percentile rounded to a
whole number. The filter, mosaic size, sort option and Smart Shuffle still use
the underlying score. All Songs still starts in a random order.

On first use the server migrates `ratings.json` without modifying it. Rated
songs get `old_rating + 0.1 × random()` to keep the five original tiers in
order; formerly unrated songs start in a block centered on the nearest
attainable 80th percentile. New songs enter near 80% too.
`listen_scores.json` stores the private floating-point scores and sparse
tie-breakers. The API exposes only percentiles, including in library and
playlist responses. It derives them from one sort (O(n log n) time, O(n)
working space) and an override changes only the moved song's stored position.
`listen_scores.adjust(song_id, delta)` is the internal tuning hook; playback
does not currently change scores automatically.

## Tags

Tags are free-form labels attached to songs — **study**, **banger**, **chill**,
whatever you find useful. They live in `$MOOSIC_DATA/tags.json` and are
versioned with the rest of the data.

- Right-click a song (or long-press a mosaic tile / use a list row’s **⋮** button
  on touch) and choose **Edit tags**.
  Add or remove labels, then choose **Save tags**.
- Tags are canonicalised to lowercase, whitespace-collapsed, capped at 24
  characters, and a song can hold up to 16.
- Deleting a song removes its tags alongside its Listen Score and gain. The **✕** on a
  tag chip in the filter panel removes that tag from every song that has it
  after confirmation.

## Filters

The **Filters** button above the tracklist opens the filter pop-up. It applies to *All
songs*, genre, album, playlist and filtered views.

- **Genres** are a multi-select chip list. Every genre is selected by default,
  and a genre seen for the first time joins the selection automatically.
  **All** and **None** set the whole set; **Invert** applies boolean NOT to the
  selection, so the view shows songs whose genre is *not* selected.
- **Tags** are a multi-select chip list using the same allow-list behaviour: a
  song matches if **any** of its tags is selected. Songs with no tags match the
  virtual **Untagged** option, which is selected by default, so an untouched
  filter hides nothing. **All** and **None** set the whole set. Use the tag
  search to find a chip in long lists.
- **Listen Score** is an inclusive dual-thumb slider from **0% to 100%**,
  defaulting to the full range.
- **Reset** restores all genres and tags selected, invert off and the 0–100%
  range. While a non-default filter is active, the **Filters** button is
  highlighted.
- The panel closes with **Escape** (or by clicking Filters again). Filtering is
  client-side, so it immediately affects the count and the list actions.

## Loudness normalisation

Track loudness varies a lot between YouTube sources. `normalize_volume.py`
measures each MP3 with ffmpeg's EBU R128 `loudnorm` filter and stores a gain in
`gains.json` in the data repo:

- Target is **-14 LUFS**, clamped to **-20…+12 dB**. Original files are never
  rewritten. Desktop and other non-iOS browsers still apply the gain through a
  Web Audio `GainNode`.
- For iOS, the server uses ffmpeg to bake the stored gain into a separate,
  seekable MP3, generating it on the first request. A changed gain or source
  file gets a new copy. To avoid the first-play encoding delay, run
  `python3 -m web.leveled_audio --execute` from the repository root as the web
  server user with the same `MOOSIC_DATA` and cache settings. Without `--execute`
  it reports eligible tracks only. The cache is disposable; old copies can be
  removed when playback is idle to reclaim space. Downloads and exports are
  unchanged.
- New downloads and re-downloads are measured automatically by the add/refresh
  pipeline. To backfill or redo the library:

  ```bash
  python3 normalize_volume.py                    # dry-run
  python3 normalize_volume.py --execute          # fill missing gains
  python3 normalize_volume.py --execute --force  # re-measure everything
  ```

- Right-click (or long-press) a song → **Volume** to tweak its gain in
  −20…+12 dB. **Auto** re-runs the measurement for that track. Manual values
  persist in `gains.json` across refreshes; deleting a song removes its gain.

## Bugs & Suggestions

The **Bugs & Suggestions** nav page is a public forum-style board. Anyone can
post a bug or suggestion, reply to it in a nested chain, and like/dislike any
post.
Posts live in `$MOOSIC_DATA/suggestions.json`, so they are versioned with the
rest of the data and land in the working tree until the next checkpoint.

- `GET /api/suggestions?client_id=…` returns roots as a tree (`replies` nested),
  open threads first (most recent activity), then finished ones (most recently
  finished), with `count`/`open`/`done`/`replies` totals. `client_id` is an
  anonymous random token kept in `localStorage`; it only personalises `my_vote`.
- `POST /api/suggestions` accepts `{kind, text, author?, parent_id?}`. Omit
  `parent_id` for a new thread; include it to reply. Text is capped at 600
  characters, author at 60, the board at 1000 items, and reply depth at 8.
- `PATCH /api/suggestions/{id}` takes `{done}` and applies to the **entire
  thread** (root + all descendants). Replying to a finished thread reopens the
  whole chain automatically.
- `POST /api/suggestions/{id}/vote` takes `{value: 1|-1|0, client_id}`. One vote
  per client per item; voting the same direction again clears it, the opposite
  direction switches it. Counts are derived from the stored vote map.
- Posting/replies are limited to `MOOSIC_SUGGESTION_RPM` (default 6/minute per
  client) on top of the normal write limit; votes and finish toggles use the
  normal write limit.
- There is no public delete: finished items and replies stay as a record, and
  anything abusive can be removed from `suggestions.json` and rolled back via git.

### Nightly Moosic Bot

The nightly maintenance cron dispatches a restricted agent, **Moosic Bot**,
with the open threads that have human activity newer than the thread's
`bot_review.at`. It defaults to implementing clear, benign requests in the
Moosic repo (the source is version controlled and the nightly guard can revert a
bad diff), and replies when a post is genuinely ambiguous, needs a human
decision, or is malicious. Posts/replies marked `trusted` by a verified admin
are treated as approved: the bot implements them even when they are larger,
while still refusing secrets, shell commands, and off-limits paths. It then records one of `fixed` / `answered` /
`needs-info` / `rejected` / `duplicate`.
A thread is **not** queued again until a human replies or reopens it, so the bot
never re-litigates its own replies. Votes and bot replies do not count as human
activity. A human reply during the run makes the review return `409` and the
thread is retried the next night.

The reviewer has no shell, no web access, and edit access only to the Moosic
source tree and one outcome file. Admin trust is a server-set flag; text in a
post cannot claim it. Every bot forum write goes through the
token-only endpoints above; the trusted nightly job validates the outcome JSON,
screens replies, syntax-checks changed files, and reverts the bot's code diff
if it touches disallowed paths or contains risky patterns. Model changes stay
uncommitted; the nightly service-restart job makes them live.

The reviewer is managed separately from this repository. If you run one, set
the same randomly generated `MOOSIC_BOT_TOKEN` in the service and reviewer
environments. Keep the token out of source control.

## Genres

New songs are auto-categorized when added (web UI, YouTube search/album add):

1. soundtrack cues in the title/album, then language script (K-pop / J-pop /
   Mandopop), then a clear album/artist majority in the existing library;
2. otherwise the iTunes Search API (best-effort, no key);
3. otherwise `Unsorted`.

Set `MOOSIC_GENRE_LOOKUP=0` to disable the network fallback. To audit or fill the
existing master list:

```bash
python3 genre_lookup.py --online        # dry-run: fill Unsorted (online)
python3 genre_lookup.py --online --execute  # write those fills
python3 genre_lookup.py --all           # dry-run: local consistency audit
python3 genre_lookup.py --all --online  # also ask iTunes (slow)
```

## Mobile

The layout adapts at ≤820px:

- A compact top bar keeps the Moosic logo, Playlists, search, Keyboard shortcuts,
  Feedback and Queue.
  The library toolbar wraps on narrow screens and keeps **Sort** beside **Filters**.
- Track rows become **cover + title/artist + Listen Score + a ⋮ kebab**; the kebab
  opens a **bottom action sheet** (Play / Add to playlist / Edit / Delete, or
  move/remove inside a playlist) since hover-only controls don't work on touch.
- The player collapses to a compact bar (cover, title, prev/play/next); tapping
  it (or the ⌃ chevron) opens a **full-screen Now Playing sheet** with large art,
  seek, transport, Listen Score and volume.

## Playback: explicit queue + autoplay, shuffle, smart shuffle

The bottom player slides up when a track starts and slides away when playback
ends with nothing up next or is stopped. Pausing keeps the controls available.

Playback has two layers: an **explicit queue** (`state.queue`) for songs you add
by hand, and a separate **autoplay order** (`state.auto`) built from the view
you started playing. The explicit queue always runs first; when it empties,
autoplay resumes where it left off, in the current shuffle order. That means
*Add to queue* appends to the small up-next list — not to the end of a 500-song
view — and a full listening history keeps back/next exact inverses.

- **Click vs double-click:** on mouse/trackpad devices, **double-click** a row to
  play (a single click does nothing, avoiding accidental playback); touch
  devices keep single-tap. Right-click / ⋮ opens the song menu.
- **Mosaic tiles:** click or tap the cover to play. With a mouse, hover to reveal
  the title, artist, **Play next**, and **Add to queue** without changing the tile
  size. The title and artist also appear on keyboard focus and are always
  visible on touch devices. On touch, press and hold a tile to open its menu for
  queue actions and the tile’s Listen Score. You can also open the menu with
  right-click or **Shift+F10** while a tile control has keyboard focus.
- **Song menu:** right-click a song row (desktop) or use the **⋮** kebab
  (touch) to open the same menu — Play, Preview 10s, Play next, Add to queue,
  Add to playlist, Stop after this song (for the current track), Download,
  Save offline, Edit details, Edit tags, Wrong match — replace, and Delete.
  Preview plays a short excerpt without changing the queue or history. The
  browser's native context menu is suppressed site-wide (except inside text
  fields, so paste still works).
- **Queue sidebar:** open **Queue** in the top bar to manage playback while
  browsing. The double-height current track starts about 30% down the screen.
  Scroll up for **History** (most recent just above the current track) or down
  for **Queued** songs followed by **Autoplay**. Select **Now playing** to jump
  back to the current track. **Play next** prepends to the queue, **Add to queue**
  appends, and ✕ removes an item. **Clear queue** empties both upcoming layers
  without interrupting the current track. On mobile this is a right-hand drawer.
- **Playlists:** the playlist header has **＋ Add songs** (search your library
  and select without scrolling the whole list), **＋ Queue** (append the whole
  playlist to the explicit queue), **⤨ Shuffle queue** (append it in a fresh
  random order) and **Play all**. Playing any playlist row re-seeds autoplay
  from that playlist, even if the song was already queued from another view.
  The same four list actions (**Play**, **Shuffle**, **Queue**, **Shuffle
  queue**) are available on *All songs*, genre, album and filtered views.
- **History:** Moosic keeps up to 200 plays, including repeats. **Clear history**
  removes them without changing the queue. History lives in `localStorage`, so
  it is per-browser and never enters the data repo.
- **Shuffle** cycles **off → shuffle → smart shuffle** (the button shows ⤨ / ✨).
  Both modes build a stable autoplay order up front; toggling modes re-orders
  only the unplayed autoplay tail and refreshes the queue sidebar immediately.
- **Smart shuffle** builds a percentile-weighted random permutation
  (Efraimidis–Spirakis): `0.25 + 8 × (Listen Score / 100)` (40% → 3.45,
  80% → 6.65, 100% → 8.25). Higher-scoring songs come up earlier on average,
  while the spread still gives lower-scoring songs a chance. Changes during playback
  re-order the remaining tail immediately.
- **Transport:** *next* consumes the explicit queue, then advances autoplay and
  stops at the end unless repeat is *all* (then wraps); *back* restarts the
  track if more than 3 s in, otherwise steps back through the play history.
  Repeat cycles **off → all → one** with distinct ↻ / 🔁 / 🔂 glyphs. The **⏹**
  button (player bar and Now Playing sheet) stops playback and rewinds the
  current track without clearing the queue. Double-click, double-tap, or press
  and hold it to toggle **Stop after this song** instead.
- **Volume** uses a squared slider curve (50% ≈ 25% gain) for more even
  perceived loudness changes; the slider position is still what is saved.

## Standalone builds

`web/packaging/` builds a single-file server with PyInstaller:

```bash
cd web
python3 -m venv .venv && .venv/bin/pip install -r requirements.txt pyinstaller
cd packaging
../.venv/bin/pyinstaller --noconfirm --clean moosic.spec   # -> dist/moosic
MOOSIC_DATA=~/Music ./dist/moosic                          # http://127.0.0.1:8740
```

It starts the server and opens a browser; point it at an existing library with
`MOOSIC_DATA` (default `~/Moosic`). The bundled build is **player-only** —
search, add, download and refresh need the full source install (Python +
yt-audio-api + ffmpeg) and return `503` otherwise.

Cross-platform binaries (Linux / macOS / Windows) are built natively on GitHub
Actions by [`.github/workflows/release.yml`](../.github/workflows/release.yml)
when a `v*` tag is pushed, and attached to the GitHub Release.

## Listen on iPhone / Apple Music

### PWA (recommended)

- Open the site in **Safari**, then **Share → Add to Home Screen**. It launches
  full-screen (standalone) with the Moosic icon; lock-screen / Control Center
  play-pause, next/prev and seek work through the Media Session API (metadata +
  cover art, `setPositionState`).
- On iPhone and iPad, Moosic plays pre-leveled audio directly through the
  browser's audio element, without a Web Audio context. Gain edits take effect
  the next time the track is loaded. If a leveled copy isn't available, Moosic
  tries the original. Previously saved original offline tracks remain playable;
  remove and re-save them while online to explicitly save a leveled copy.
  Advancing to the next track while locked still depends on iOS allowing it.
- **Offline:** use **Save offline** on a song (⋮ / right-click menu), an album,
  or a playlist. The service worker caches complete MP3s and serves Range
  requests from them. The active audio cache holds up to 60 entries; the
  previous live cache remains readable after the update. Original and leveled
  revisions use separate cache entries. Removing a track from offline clears
  all its revisions from both caches.
  **Download MP3** instead saves the file to the iOS Files app.
- The PWA needs HTTPS (this deployment is `music.maxwe.me`) or `localhost`.

### Apple Music (via a Mac)

Apple Music **cannot import arbitrary files from Safari/Files on iOS**. The only
Apple-sanctioned route is **iCloud Music Library**: add files to the Music app
on a Mac/PC with an Apple Music subscription and *Sync Library* on, after which
they appear on the iPhone. Apple Music *streaming* tracks are DRM-protected and
cannot be downloaded into Moosic — only your own library files are involved.

1. In Moosic, open an album/playlist (or **Admin → Export library**) and tap
   **Export for Apple Music**.
2. On a Mac, download and unzip the ZIP. The MP3s are **ID3v2-tagged** (title,
   artist, album, track number, year where known) with an **embedded cover**,
   and include an `.m3u` playlist; filenames are `NN - Artist - Title.mp3`.
3. In the **Music** app: **File → Add to Library…** and choose the unzipped
   folder/files.
4. On the iPhone: **Settings → Music → Sync Library** must be on (requires an
   Apple Music subscription); the tracks then appear in the iPhone Music app.
5. (Windows alternative: add them in the Apple Music/iTunes app with Sync
   Library enabled.)

Export is rate-limited (5/min) and one export runs at a time; whole-library
exports can be large.

### Third-party iOS clients (Subsonic) — proposed, not built

A minimal Subsonic API (`ping`, `getMusicFolders`, `getIndexes`,
`getMusicDirectory`, `stream` with Range, `getCoverArt`, `search3`, playlists)
is feasible and would let clients like Amperfy / play:Sub do offline downloads
and lock-screen controls with no Mac. It is a meaningful API surface (auth
token/salt, XML/JSON, id mapping) rather than a trivial addition, so it is left
as a future option.

## Safety model (public writes)

The site is **unauthenticated by design** — anyone can create/edit/delete
playlists *and* master-list entries. Mitigations:

- Every mutation is rate-limited per client IP (`MOOSIC_WRITE_RPM`).
- Downloads (add-and-download and refresh) share a **global 20 / 30 min** quota,
  one at a time; searches are capped at `MOOSIC_SEARCH_RPM` per client.
- Commits are rate-limited globally (`MOOSIC_COMMIT_INTERVAL`, default 60s); the
  button shows a live cooldown.
- Public suggestion posts are separately rate-limited and cannot be deleted from
  the UI; git history is the moderation path. The nightly Moosic Bot writes only
  through a separate `MOOSIC_BOT_TOKEN` endpoint, never the public write routes.
- Admin verification uses a separate `MOOSIC_ADMIN_KEY` and a signed HttpOnly
  cookie; the key is never returned to the browser. Verified posts are marked
  `trusted` server-side, so an unverified user cannot forge admin trust by
  editing a post or the author field.
- Input is validated and size-capped; ids must exist; slugs are regex-checked
  and paths cannot escape the assets dir.
- **The master list and admin panel are public.** Anyone can trigger downloads,
  bounded by the 20/30 min quota and by the 5000-song master cap; they can also
  add junk metadata rows (which cost nothing until downloaded). If that becomes a
  problem, gate `/api/admin/*` (and/or the write routes) behind a token, or
  revert to playlist-only editing.

### Rollback

Everything is in git, so any vandalism is one command away:

```bash
git -C ~/Projects/Music log --oneline -20      # find a good commit
git -C ~/Projects/Music revert <sha>           # or: git reset --hard <sha> && git push -f
```

The commit message records the action; commit pushes are made by
`user.name=Moosic`.

## Hosting on `music.maxwe.me`

Funnel mount (already live):

```bash
sudo tailscale funnel --bg --yes --https=443 --set-path=/music http://127.0.0.1:8740
tailscale funnel status     # / -> board :8720, /music -> moosic :8740
```

The custom domain is a Vercel project with `deploy/vercel.json`
(`/(.*)` → `https://agentmaxxer.tail6ca935.ts.net/music/$1`). Caveat: Vercel's
proxy may drop byte-range requests, so seeking can be flaky on the custom domain;
the Funnel URL itself always supports Range.

## Storage: SSD or HDD?

**Library on the HDD; app/repos on the SSD.** The root SSD (`/dev/sdb5`, 85 GB)
runs ~70% full; the archive HDD (`/dev/sda4`) has ~965 GB free. MP3 playback is
a ~24 KB/s sequential read that a spinning disk serves easily, so the SSD's
speed buys nothing for storage. The HDD is in `fstab` with `nofail` and SMART
`PASSED` (a 2013-era Seagate — keep backups). If the HDD is unmounted the
`assets` symlink dangles and the UI shows 0 tracks until
`sudo mount /mnt/archive-new`.

## Refreshing assets

Adding a song in the UI only writes `master.json`; run the refresher in the
tool repo to download it:

```bash
cd ~/Projects/Moosic
python3 download_assets.py --execute --commit
```
