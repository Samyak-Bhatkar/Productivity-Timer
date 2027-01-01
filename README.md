# Grand Dial — Focus Timer & Projects

A standalone, offline-ready Pomodoro watch-dial web app (PWA) with local project tracking, Today and 7-day daily average readouts, inline SVG statistics, and a continuous **"Ring until I stop"** alarm.

## Features
- **Split-pane layout**: 400px watch-dial timer on the left with mode tabs above; independently scrollable project cockpit and stats on the right.
- **Projects only (local storage)**: Add, rename, archive/restore, and delete projects, with optional **starting hours** (counted in totals only — excluded from Today, averages, streak, XP, and charts). Selector locks while a focus session is running.
- **Ring until I stop (default ON)**: Web Audio API synthesized alarms (`Bell`, `Chime`, `Digital`, `Kitchen`), volume control, optional repeat count, focus sounds (`Ticking`, `White`/`Brown Noise`), desktop notifications, persistent tab-title flash, and a **Test Alarm** button in Settings. Stopped by **Stop Alarm**, `Space`, or `Esc`.
- **Stats**: Filters for `7d / 30d / Year / All` and `Project / All`, weekly strip (Mon/Sat/Sun start), hours per day with 30-day rolling average, weekday averages, hourly activity (`00–23` in `12h` or `24h`), projects table, and JSON Export/Import.
- **Privacy & offline**: Zero backend, zero cloud tracking, zero build step. Works offline via `sw.js` and installs to ChromeOS/desktop via `manifest.webmanifest`.

## Run tests
```bash
node tests/core.test.js
```

## Live / Local use
- **GitHub Pages**: Enable **Settings → Pages → Deploy from a branch → `main` / `/ (root)`**.
- **Local**:
  ```bash
  python3 -m http.server 8080
  ```
  Then open `http://127.0.0.1:8080/`.
