# OTUS Lesson Harvester Firefox Extension

This WebExtension automates downloading lesson metadata and media playlists from `otus.ru/learning` pages. It scans each lesson card, extracts agenda information, fetches Boomstream assets, and stores the results in a structured folder tree.

## Requirements

- Firefox ≥ 109
- Node.js ≥ 18 if you want to use `web-ext`
- `web-ext` CLI (install with `npm install --global web-ext` or run via `npx web-ext`)

> The project has no runtime npm dependencies; the CLI is only needed for running or linting the extension locally.

## Quick Start

1. **Clone the repo**
   ```bash
   git clone <repo-url>
   cd firefox_plugin
   ```

2. **Run the extension in Firefox (temporary)**
   ```bash
   web-ext run --source-dir .
   ```
   The browser spawns with the extension loaded. Navigate to an `https://otus.ru/learning/*` page, open the popup, set an output prefix, and click **Start**.

3. **Lint the extension**
   ```bash
   web-ext lint --source-dir .
   ```

## Expected Output Structure

When you run the harvester against a lesson page, it creates the following layout per lesson `N`:

```
<output-prefix>/
├─ N/
│  ├─ name.txt
│  ├─ agenda.txt
│  ├─ N.log
│  └─ <media-index>/
│     ├─ file_name.txt
│     ├─ [KEY]
│     ├─ playlist.m3u8
│     ├─ chunklist.m3u8
│     └─ chunklist_<RESOLUTION>.m3u8
```

Every media item receives its own subdirectory numbered from `1`, containing the Boomstream key, playlist, and all available chunklists. The highest-resolution chunklist is duplicated to `chunklist.m3u8` for convenience.

## Notes

- The extension uses the Firefox `downloads` API to write data URLs; ensure automatic downloads are allowed or grant permission when prompted.
- If Boomstream responses change format, adjust `fetchBoomstreamAssets` in `src/background/runner.js` to match the new structure.
- The legacy network observer in `src/background/network.js` is currently optional; the runner performs active fetches for deterministic output.

## Troubleshooting

- **Popup stuck on "Starting…"**: confirm the active tab is on an `otus.ru/learning/*` URL and the page completed loading.
- **Missing files**: check Firefox's download permissions and review the popup log window for error entries.
- **Boomstream authorization**: the script reuses your current session; ensure you are logged into OTUS before starting the run.

