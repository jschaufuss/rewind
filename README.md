# Rewind

A self-hosted "Spotify Wrapped"-style experience for [Navidrome](https://www.navidrome.org/) users. Rewind reads from your Navidrome data directly and turns your scrobble history into a rich, visual recap of your listening habits, broken down by year or across all time.

## Differences from the original Rewind

This fork builds on [BernardoGiordano/rewind](https://github.com/BernardoGiordano/rewind). Compared with the original's `master` at commit `c7fa748` (checked December 1, 2026), it adds:

- **Full Wrapped video export:** Download the selected recap as an MP4 with ten seconds per slide and its matching music. A song continues across consecutive slides and crossfades when the song changes. The original exports individual cards as images.
- **Scheduled Wrapped email:** Each signed-in user can configure a recipient, annual date, time and time zone. The email includes personal highlights and a link, and a test email can be sent independently of the annual schedule.
- **Optional video attachment:** If the user previously exported that year's video and it fits the configured size limit, Rewind saves a private copy and attaches it to the annual or test email. Otherwise, the email still contains the link. Videos are not generated automatically for email.
- **Docker builds from source:** The Dockerfile builds the frontend and server during image creation and includes FFmpeg for video export. Email settings and eligible videos need a separate persistent, writable Rewind data volume; Navidrome's database remains read-only.

Navidrome login, multiple users, listening statistics, music playback, the library and manual scrobbling are already available in the original. This fork does not require each user to save additional Navidrome credentials for scheduled email.

The upstream image `bernardogiordano/rewind:latest` is the original, not this fork. To use these additions, build an image from this repository, for example with `docker build -t rewind:latest .`, and use `rewind:latest` on the same Docker host.

![Demo2](assets/demo2.png)

![Demo3](assets/demo3.png)

![Demo4](assets/demo4.png)

![Demo](assets/demo.png)

![Collage](assets/collage.png)

## What you get

Rewind gives you a stories-style slideshow (think Instagram stories) that go through your personal stats: top songs, artists, albums, and genres, a listening clock that shows when you listen most, monthly trends, day-of-week breakdowns, your longest listening streaks, late-night favorites, songs you had on repeat, a "song of the month" for each month, and your favorite decades. Each card can be exported as a shareable image for your social media profiles.

Each slide plays a song from your library that fits it, streamed from Navidrome: your #1 song on top songs, the most-played song of your top artist, album, genre or decade, the song you played most in your busiest hour, weekday or month, or during your longest streak. Moving between slides crossfades to the next song. The speaker button next to the export button mutes the music, and hovering it opens a volume slider. Music needs `NAVIDROME_URL`. Browsers hold sound back until your first click or key press on the page.

**Wrapped herunterladen** prepares all slides for the selected period and downloads an MP4 with ten seconds per slide and its matching music. When consecutive slides use the same song, it continues playing; changes to another song crossfade. Preparation and encoding can take some time; keep the page open until the download starts. The server requires FFmpeg with H.264 and AAC support (included in the Docker image). Temporary images and audio are removed after the export. An annual video within the configured mail size limit is also saved on the persistent Rewind data volume for that user's email. No Navidrome password is stored for unattended video creation.

## Library and manual scrobbles

Open **Library** to browse artists, albums, and songs, including music with no recorded listens.

Choose **Add scrobble** on a song or **Scrobble album** on an album. The date defaults to today in your browser's timezone and can be changed. For an album, select when you finished listening: Rewind previews a start time for each song in disc/track order using its duration. Confirm the preview to submit the listens to Navidrome.

Manual submissions require `NAVIDROME_URL`, valid user credentials, and Navidrome's scrobble history enabled. The mounted database must be the live database belonging to that Navidrome instance. Rewind keeps it read-only and submits through the Subsonic endpoint. Navidrome may also forward these listens to external scrobbling services configured for the user/player; those services apply their own historical-date rules.

Rewind checks the local history before reporting success. If only some records can be verified, the result is uncertain: check your listening history before trying again. There is no automatic retry or undo. Albums are limited to 1,000 available tracks per submission; missing files are excluded.

## Requirements

- A running [Navidrome](https://www.navidrome.org/) instance with native scrobbling support (v0.59.0+)
- Access to the `navidrome.db` SQLite file (read-only is fine)
- Docker (recommended), or Node.js 22+

## Installation

### Docker Compose (recommended)

Create a `.env` file next to your `docker-compose.yml`:

```env
NAVIDROME_URL=http://your-navidrome-instance-ip:4533
NAVIDROME_BASE_PATH=/path/to/your/navidrome/data
SESSION_SECRET=some-random-secret
```

Build the image from this fork with `docker build -t rewind:latest .`, then use the following compose file:

```yaml
services:
  rewind:
    image: rewind:latest
    container_name: rewind
    restart: unless-stopped
    ports:
      - "42000:4000"
    environment:
      - PORT=4000
      - NAVIDROME_URL=${NAVIDROME_URL}
      - SESSION_SECRET=${SESSION_SECRET:-changeme}
      - DB_PATH=/data/navidrome.db
      - REWIND_DATA_PATH=/rewind-data/rewind.sqlite
    volumes:
      - ${NAVIDROME_BASE_PATH}/navidrome:/data:ro
      - rewind-data:/rewind-data

volumes:
  rewind-data:
```

Start it up with `docker compose up -d` and open `http://localhost:42000` in your browser.

### Manual

Clone the repository and build the project:

```bash
npm install
npm run build
```

Create a `.env` file in the project root with the same variables listed above, then start the server:

```bash
npm start
```

The app will be available at `http://localhost:4000` by default.

## Development

The frontend in `web/` is an [srl](https://github.com/BernardoGiordano/srl) application. The Express server in `server/` serves the API, and in production the built frontend too.

```bash
npm run dev
```

This starts the API on port 4000 and the srl development server on `http://localhost:8000`, which proxies `/api` to the API and updates open pages as you edit. Run the checks and tests with:

```bash
npm run check
npm test
```

`npm run check` type-checks the JavaScript and every template, and `npm run build` writes the production frontend to `dist/web` and the server to `dist/server`.

## Configuration

| Variable | Description |
|---|---|
| `NAVIDROME_URL` | Base URL of your Navidrome instance (e.g. `https://music.example.com`) |
| `NAVIDROME_USER` | (Optional) Pin Rewind to a single Navidrome user — see _Authentication_ below |
| `NAVIDROME_API_KEY` | (Optional) Password / API key for the pinned user above |
| `SESSION_SECRET` | (Optional) Secret used to sign session cookies. If unset, Rewind generates one and persists it to `.rewind-session-secret` in the working directory. |
| `PUBLIC_URL` | Public base URL of this Rewind instance, used for links in email. |
| `SMTP_HOST`, `SMTP_PORT` | SMTP server and port (port defaults to 587). |
| `SMTP_SECURE` | Set to `true` for implicit TLS, typically port 465. The default is `false`, allowing STARTTLS. |
| `SMTP_REQUIRE_TLS` | Defaults to `true`, requiring STARTTLS when `SMTP_SECURE` is false. Set to `false` only if your SMTP relay intentionally runs without TLS. |
| `SMTP_USER`, `SMTP_PASSWORD` | SMTP credentials, if authentication is required. |
| `SMTP_FROM` | Sender address, for example `Rewind <rewind@example.com>`. |
| `REWIND_DATA_PATH` | Writable SQLite file for personal email settings. Persist this file and its directory across container updates. Defaults to `data/rewind.sqlite`. |
| `MAIL_ATTACHMENT_MAX_BYTES` | Maximum video size in bytes for an email attachment; defaults to 10485760 (10 MiB). SMTP encoding adds overhead, so configure this below your server's message limit. |

Cover art fetching requires `NAVIDROME_URL` to be set. If it's not, Rewind will still work; you just won't see album artwork on the cards.

## Authentication

Rewind supports two modes:

- **Single-user (transparent):** if both `NAVIDROME_USER` and `NAVIDROME_API_KEY` are set and resolve to a real Navidrome user, Rewind auto-logs in everyone who visits as that user.
- **Multi-user (login):** if either of those variables is missing, Rewind shows a login page where any Navidrome user can sign in with their username and password. Credentials are validated against your Navidrome instance via the Subsonic API. Sessions are stored in an encrypted, `HttpOnly` cookie and persist until logout.

## Wrapped email

Configure `PUBLIC_URL`, `SMTP_HOST`, `SMTP_FROM`, and the other SMTP settings as needed. Mount a writable, persistent directory at `/rewind-data` and set `REWIND_DATA_PATH=/rewind-data/rewind.sqlite`; the bundled Compose file does this. Do not mount the Navidrome database read-write for this feature. Use one Rewind instance for scheduled delivery. `PUBLIC_URL` must be reachable by recipients, who sign in with their own Navidrome credentials.

Each signed-in user can open **Wrapped per E-Mail** from the account menu, enter an address, and choose a local date, time and IANA timezone. For a new setting, delivery is selected by default for December 1 at 12:00 in the browser's timezone; it only starts after the user saves an email address. Users may disable it, and existing saved preferences are preserved. The scheduler checks once a minute and catches up after downtime; enabling a schedule after its date has passed sends the current year's message on the next check. The automatic message is sent at most once per year, even when the schedule is changed. **Testmail senden** sends a separate test to the saved address without changing the annual schedule or its sent status. The message includes links to view the annual recap and download its video. After sign-in, the download link uses the user's saved video if available; otherwise it starts an export in the browser. If the user previously downloaded that year's video and its size is within the limit, the saved video is attached. If none is available or the server rejects the message with SMTP 552, the email is sent with the links alone. Saved videos are private files under `videos/` alongside `REWIND_DATA_PATH`; manage retention and backups for this directory accordingly.
