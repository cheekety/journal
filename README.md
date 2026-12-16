# Journal

A small self-hosted journal. Entries sit on a horizontal **timeline** that you can drag, scroll or fling. You can attach photos to any entry. Each photo shows as a tiny thumbnail on the timeline card.

Photos can come from four places:

| Source | How | Stored |
|---|---|---|
| **Upload** | "Upload…", drag files onto the editor, or paste | copied into `data/uploads/` |
| **Local photos** | "Local photos…" browses a folder on the server (`LOCAL_PHOTOS_DIR`) | linked by path; the original is never copied |
| **Nextcloud** | "Nextcloud…" browses your Nextcloud over WebDAV | linked by path; served through the journal |
| **Link URL** | any image URL, or a Nextcloud public share link (`https://cloud…/s/TOKEN`) | linked by URL |

Every photo gets a 160×160 JPEG thumbnail in `data/thumbs/`. The timeline stays fast even with large originals, and the icons still show when Nextcloud is offline.

## Run it

You only need Node.js 18 or newer. There is nothing to `npm install`.

```sh
LOCAL_PHOTOS_DIR=~/Pictures node server.js
# open http://localhost:8080
```

Or with Docker. First edit the paths and settings in `docker-compose.yml`, then:

```sh
docker compose up -d
```

## Configuration (environment variables)

| Variable | Default | Meaning |
|---|---|---|
| `PORT` / `HOST` | `8080` / `0.0.0.0` | where to listen |
| `DATA_DIR` | `./data` | entries (`entries.json`), uploads, thumbnails |
| `LOCAL_PHOTOS_DIR` | – | folder to browse for local photos (read-only access is enough) |
| `NEXTCLOUD_URL` | – | e.g. `https://cloud.example.com` |
| `NEXTCLOUD_USER` | – | your Nextcloud login name |
| `NEXTCLOUD_APP_PASSWORD` | – | create one in Nextcloud → Settings → Security → *Devices & sessions* |
| `JOURNAL_PASSWORD` | – | if set, the browser asks for it (HTTP Basic auth; any username) |

Buttons for sources that are not configured are hidden.

**Exposing it to the internet:** set `JOURNAL_PASSWORD` and put the journal behind HTTPS, for example with a Caddy, Traefik or nginx reverse proxy. The server can fetch linked image URLs for thumbnails, so don't leave it open without a password.

## Using the timeline

- **Drag** with the mouse or a finger to move in any direction. A quick flick keeps it gliding.
- **Scroll wheel / trackpad** moves through time. **Shift+scroll** moves up and down when there are many stacked cards.
- **Ctrl/⌘+scroll**, trackpad pinch, two-finger pinch on touch, or the **− / +** buttons zoom from years down to single days.
- The **bar at the bottom** shows the whole journal. Click or drag it to jump anywhere.
- Keys: `←` `→` move · `↑` `↓` up/down · `+` `−` zoom · `T` today · `Home`/`End` first/last entry · `N` new entry · `/` search.
- Search dims entries that don't match. **Enter** jumps to the next match.

Click a card to read it. Click a photo icon to open it full size, and "Open original" takes you to the file, e.g. in Nextcloud.

## Backups

Everything you write lives in `DATA_DIR`, so back up that folder. Local and Nextcloud photos stay where they are. Unused uploads and thumbnails, for example from an editor you cancelled, are cleaned up after a day.

## Tests

`npm test` runs an end-to-end check. It starts the journal against a fake Nextcloud and a temporary photo folder, then drives the UI in Chromium. It needs `playwright` available.
