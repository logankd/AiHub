# AiHub

Local control panel, agent coordinator, and personal hub for AI-assisted development workflows.

## Prerequisites

- **Node.js 24+** (uses built-in TypeScript stripping and `node:sqlite`)
- **Optional:** `claude` or `agy` CLI on `PATH` to launch hosted chats and headless runs

## Quick Start

```powershell
npm install
npm start
```

`npm start` builds the web client into `dist/web` and starts the server at `http://127.0.0.1:4317`.

Other run modes:

```powershell
# Build the web UI once, then run the server
npm run build
npm run dev

# Serve src/web live through Vite middleware during frontend development
$env:AIHUB_WEB = 'dev'
npm run dev
```

## Configuration (Optional)

AiHub runs out of the box with neutral defaults (watching `.scratch` inside the repository). To customize story roots, model pricing, Hub schedules, Slack notifications, or remote phone access, copy the example config to `aihub.config.json` (gitignored) and edit it, or use the **Settings** view in the UI:

```powershell
Copy-Item aihub.config.example.json aihub.config.json
```

## Checks and Tests

Run the TypeScript type-check and unit tests (point `AIHUB_LOG_DIR` at a temporary folder so tests do not write to `logs/`):

```powershell
npm run check

$env:AIHUB_LOG_DIR = Join-Path ([System.IO.Path]::GetTempPath()) "aihub-test-logs-$(Get-Random)"
npm test
```
