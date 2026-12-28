# Tech video player

A local Express + HTMX dashboard and yt-dlp download manager for continuous, sequential IINA playback. Requires macOS, Node.js 22+, yt-dlp, ffmpeg, and IINA.

## Setup

```sh
brew install node yt-dlp ffmpeg
npm ci
```

Put one video URL per line in `videos.txt`. Blank lines and lines beginning with `#` are ignored. The existing list is used as-is; its order is preserved.

In **IINA → Settings → Advanced**, enable advanced settings and add these **Additional mpv options**:

| Name | Value |
| --- | --- |
| `input-ipc-server` | `/tmp/tech-video-player.sock` |
| `keep-open` | `yes` |

Restart IINA after changing these settings. Use one IINA playback window for this app, and turn off shuffle and repeat. The app disables mpv repeat during managed playback. IINA's [IPC setup discussion](https://github.com/iina/iina/issues/3370) explains the socket configuration; the [mpv manual](https://mpv.io/manual/stable/#json-ipc) documents the interface.

```sh
npm start
```

Visit **http://127.0.0.1:3000**. The app downloads the first six videos, one at a time, then creates **`playlist.m3u8` in this project directory**. Open that file in IINA. Keep the app running while IINA plays. HTMX is served locally; the dashboard does not need a CDN.

The dashboard includes live, scrollable code blocks with full yt-dlp stdout and stderr, including retry history. Logs survive app restarts in `data/download-logs/` and are deleted when their video leaves the rolling cache. Output from processes run before logging was enabled cannot be recovered.

The dashboard shows the saved current video, IINA connection/pause status, download progress, failed-attempt count, next retry time, and six cache slots. `/api/status` exposes the same state as JSON. The server listens only on the local machine.

## Playback and storage behavior

- Initially the cache contains videos 1–6. At video 4, video 1 is permanently deleted and video 7 downloads. At video 5, video 2 is deleted and video 8 downloads. This follows the examples: **two previous + current + three ahead**, totaling six.
- The app reads the actual current file from IINA once per second; it does not estimate from elapsed time. Pausing or quitting IINA preserves the saved current video.
- The on-disk playlist always starts at the saved current video, followed by contiguous downloaded successors. Previous files remain in the cache for the retention period but are omitted from this reopening playlist. Reopen the project playlist, rather than an old IINA history entry. This guarantees the starting **video**; exact timestamp restoration is left to IINA's own resume setting.
- The running IINA queue is updated through IPC without restarting the current file. Merely rewriting an M3U file would not update an already-open queue.
- At the end of `videos.txt`, the next downloaded occurrence is video 1 again. Even lists shorter than six work: each occurrence gets a separate cache slot.
- If a download fails, the app waits **30 minutes after the failed attempt** before trying that file again. Failed-attempt counts and deadlines survive app restarts. Click **Retry now** to bypass the wait; the dashboard displays the backend response and the logs show the result. Duplicate requests cannot start overlapping downloads. `POST /api/retry` provides the same action with a JSON response. Every successful download resets the counter to zero. The first failure shows 1; the next failed retry shows 2.
- Missing videos are never skipped. IINA waits at the last available video's end and resumes when its successor becomes available. `keep-open=yes` is needed for this behavior. Pausing mid-video is respected.
- Only the app's numbered directories under `videos/managed/` are deleted, using filesystem removal (not Trash). Unrelated files in `videos/` are untouched and are not automatically imported. yt-dlp partial files may temporarily consume additional space; failures clean their slot before retrying. Downloads are capped at 1080p; this is a six-video limit, not a byte quota.
- State lives in `data/state.json`, written with atomic replacement. A lock prevents two app instances from operating on the same cache. If IINA is unavailable, downloads can finish filling the buffer, but the saved playhead does not advance.

Keep the app running before reopening the playlist. There can be a roughly one-second tracking delay at transitions. IINA must retain its IPC configuration, and the app must remain running for live queue updates and indefinite looping. An unavailable video will block forward progress until it can be downloaded.

## Run at login and restart after crashes

Generate a launchd configuration using your installed Node runtime:

```sh
npm run launchd:generate
mkdir -p "$HOME/Library/LaunchAgents"
cp local.tech-video-player.plist "$HOME/Library/LaunchAgents/"
launchctl bootstrap "gui/$(id -u)" "$HOME/Library/LaunchAgents/local.tech-video-player.plist"
```

Stop any foreground `npm start` first. This starts the app now and at subsequent logins, and restarts it after exits. It does not automatically open IINA. The generated file uses the absolute Node and project paths; regenerate/reinstall it if either moves. Service stdout/stderr go to `/dev/null` to avoid accumulating logs; run `npm start` in a terminal to diagnose startup errors.

Stop the service:

```sh
launchctl bootout "gui/$(id -u)" "$HOME/Library/LaunchAgents/local.tech-video-player.plist"
```

To disable future login starts, remove the copied plist from `~/Library/LaunchAgents`. Ensure macOS does not sleep while plugged in; launchd cannot play videos while the computer is asleep or powered off. A logged-in desktop session is required for IINA.

## Configuration and maintenance

Optional environment variables:

| Variable | Default |
| --- | --- |
| `PORT` | `3000` |
| `IINA_SOCKET` | `/tmp/tech-video-player.sock` |
| `YT_DLP` | `yt-dlp` found on PATH |

The launchd template includes Homebrew's standard executable directories. If you customize environment variables, add them to its `EnvironmentVariables` dictionary before installing it.

Stop the app and IINA before changing `videos.txt`. To start a new list from its beginning, remove `data/state.json`, `playlist.m3u8`, and the app-owned `videos/managed/` directory, then restart. The app accepts reordered unique lecture URLs and bracket edits. It refuses a different set of lectures while old state exists so old cache files cannot silently map to different URLs. A corrupt state file likewise causes an explicit startup failure rather than resetting playback without notice.

If the dashboard says IINA is disconnected, verify the socket option, restart IINA, and open the generated playlist. If downloads fail, the dashboard shows yt-dlp's error; update yt-dlp as needed. The process uses `--ignore-config` for predictable output; it does not load your personal yt-dlp config. Each attempt has a four-hour timeout. Download URLs must be individually accessible to yt-dlp.

## Tests

```sh
npm test
```

Tests use temporary caches, fake downloads, and a simulated mpv endpoint; they do not download the real list or require IINA. Actual IINA UI behavior and live YouTube availability require an end-to-end check on the configured Mac.

## Supplementary content

Place a comma-separated bracket list on the line below a lecture. Entries can be YouTube video IDs, playlist IDs starting with PL, or video/playlist URLs. Preparation starts on app startup. See **Supplementary downloads** on the dashboard for progress, failures and retries.

The supplementary worker waits 90 seconds after each media download attempt before fetching another media file. This includes playlist members. Ordinary lecture buffering runs independently. Supplementary files persist under `videos/supplementary/`; checkpoints and source metadata live in `data/supplementary.json`. The ordinary six-lecture cache still rotates. Reordering an existing list of unique lecture URLs preserves downloaded lectures and the playhead.

Direct videos are included regardless of their parent lecture's upload date. A playlist includes only members uploaded at or before the lecture. A date without a time can establish eligibility on different days. An ambiguous same-day cutoff is reported as a failure. Members are sorted by upload time; a merged playlist takes its first member's date for placement among direct videos. If only dates are known, equal dates retain source order. FFmpeg normalizes playlist members to 720p/30 fps with stereo audio before concatenation. Allow space for the original members, normalized parts and final file during assembly.

Until all sources are ready, the live queue and reopening playlist skip the entire supplementary collection. **Approve available content** enables completed items early. An incomplete playlist stays out until its merge succeeds. Each supplementary file plays under its parent lecture, and reopening resumes at the saved supplementary item. A playlist with zero eligible members counts as complete and contributes no file.
