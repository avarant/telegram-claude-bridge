# Telegram Claude Bridge

Telegram bot that bridges messages to a persistent Claude Code subprocess and streams responses back.

## Quick Start

```bash
cp .env.example .env  # fill in TELEGRAM_BOT_TOKEN, ALLOWED_CHAT_IDS
npm install
npm start
```

## Architecture

```
Telegram ←→ Grammy Bot (index.ts)
                ↕
         Claude subprocess (claude-process.ts)
            spawned with: claude -p --input-format stream-json --output-format stream-json --verbose --include-partial-messages --settings claude-settings.json
                ↕
         PreToolUse hooks → permission-hook.sh → HTTP POST to IPC server
                ↕
         Permission Handler (permission-handler.ts) → Telegram inline keyboard (Allow/Deny)
```

### Source Files

- `src/index.ts` — Main entry: Grammy bot, message handling, final rich-message delivery, permission button callbacks
- `src/turn-stream.ts` — Streams one turn into a live rich draft (`sendRichMessageDraft`): token text, tool status line, heartbeat, stop button; plus `splitMarkdown` for the final send
- `src/claude-process.ts` — Claude Code subprocess lifecycle, stream-json message protocol
- `src/permission-handler.ts` — HTTP IPC server on localhost:19275 for permission request/response flow
- `src/permission-hook.sh` — Shell script called by Claude's PreToolUse hook, forwards to IPC server
- `claude-settings.json` — Passed via `--settings` flag, configures PreToolUse hooks (not permissions)
- `src/ipc-security.ts` — IPC token, Host check, bridge-only always-allow rules (see Security)
- `~/.config/telegram-claude-bridge/permissions.json` — Persistent always-allow rules (written by "Always" button)

### Key Technical Details

- **Stream-JSON input format**: Messages sent as `{"type":"user","session_id":"...","message":{"role":"user","content":"text"},"parent_tool_use_id":null}`
- **Hooks**: Uses `PreToolUse` (not `PermissionRequest`) — only PreToolUse fires in `-p` headless mode
- **Streaming**: `--include-partial-messages` gives token-level `stream_event` deltas. `turn-stream.ts` pushes them into a `sendRichMessageDraft` draft (native Markdown, throttled to ~2/s, one `draft_id` per turn). While a tool runs, the draft ends with a `<tg-thinking>` status line ("Reading index.ts", "Show working tree status"…). Drafts expire after ~30s, so it is re-sent every 15s as a heartbeat. Subagent events (`parent_tool_use_id` set) are ignored. If a rich draft is rejected the turn falls back to plain `sendMessageDraft`.
- **Final delivery**: when the `result` arrives the reply is sent with `sendRichMessage` (Markdown, 32k-char limit; `splitMarkdown` splits longer replies and re-opens code fences). A chunk Telegram rejects falls back to the old `markdown.ts` HTML path.
- **Stop button**: drafts are sent with `can_stop`/`keep_on_stop`. Tapping it delivers a `stopped_message_generation` update; if that chat's Claude is busy the bot runs `stopChat()`. This is the only way to interrupt (the `/stop` command was removed). `stopChat()` first denies outstanding permission prompts (`PermissionHandler.denyAllPending()`), otherwise a tool call blocked on the hook would hold the turn open until the 120s hook timeout. It then sends the stream-json control request `{"type":"control_request","request_id":"<uuid>","request":{"subtype":"interrupt"}}`; the turn ends with a `result` of subtype `error_during_execution`, the process stays alive, and the bridge sends the partial reply followed by "Stopped." It must not take the per-chat lock (the turn holds it).
- **Concurrency**: Message handler runs Claude interaction in background (not awaited) so Grammy can process permission button callbacks concurrently. Per-chat lock serializes messages.
- **Env filtering**: All `CLAUDE*` env vars (except `CLAUDE_API_KEY`) are stripped from subprocess to avoid "nested session" error. `TELEGRAM_BOT_TOKEN` is stripped too, so tool calls never see it.

## Images

- **Telegram → Claude**: Photos sent by the user are downloaded to `/tmp/telegram_photo_<id>.jpg` and passed to Claude as a file path message
- **Claude → Telegram**: Claude runs `src/send-image.sh /path/to/image.png "caption"` which POSTs to the bridge's IPC server (`/send-image` endpoint). The bridge sends the file as a Telegram photo via `sendPhoto`.
- Image sending logic: `src/send-image.sh` (script) → `permission-handler.ts` (`/send-image` endpoint) → `index.ts` (`setSendImageHandler`)

## Documents (CSV, PDF, txt, …)

- **Telegram → Claude**: Any non-photo/voice/audio file attachment goes through `message:document`. The bridge downloads it to `/tmp/telegram_document_<timestamp>_<original-name-sanitized>` (preserving the original filename + extension so e.g. `spend.csv` keeps its extension for tools like `pandas` / `csvkit`) and passes a text message to Claude: `[Document received at /tmp/telegram_document_…]` plus any caption the user added.
- Filename sanitization: anything not in `[A-Za-z0-9._-]` is replaced with `_`. If Telegram doesn't supply a filename, the name falls back to `document.<ext>`.

## Voice Messages / Audio

- **Telegram → Claude**: Voice messages and audio files are downloaded to `/tmp/telegram_voice_<timestamp>.<ext>` and passed to Claude as a text message with the file path (e.g. `[Voice message received at /tmp/telegram_voice_123.ogg]`)
- Claude uses the `transcribe` skill (`~/.claude/skills/transcribe/`) to run Whisper locally on the file
- Transcription uses pywhispercpp with the base model (~147MB VRAM, no conflict with hyprwhspr)
- Supported formats: ogg, mp3, wav, m4a, flac, opus (converted to 16kHz WAV via ffmpeg)
- **Claude → Telegram**: Claude generates audio with a TTS skill, then runs `src/send-voice.sh /path/to/audio.ogg` to send it as a Telegram voice message
- Voice sending logic: `src/send-voice.sh` (script) → `permission-handler.ts` (`/send-voice` endpoint) → `index.ts` (`setSendVoiceHandler` → `sendVoice`)

## Environment

- **`TELEGRAM_BRIDGE`**: Set to `"true"` in the Claude subprocess env so Claude can detect it's running via Telegram (used for Clanky identity in `~/CLAUDE.md`)
- All other `CLAUDE*` env vars (except `CLAUDE_API_KEY`) are stripped from the subprocess to avoid "nested session" errors

## Bot Commands

- `/start` — Show chat ID
- `/new` — Kill current Claude process and start fresh
- `/list` — List recent sessions (title + full session ID, newest first). Titles come from the session JSONL's `ai-title`/`summary` line, falling back to the first user message.
- `/resume <id>` — Resume a session by ID (full ID or any unique prefix). No inline buttons — text input only.
- `/id` — Show chat ID
- Commands are registered via `bot.api.setMyCommands()` on startup to keep the Telegram menu in sync

## Config (.env)

- `TELEGRAM_BOT_TOKEN` — Bot token from @BotFather
- `ALLOWED_CHAT_IDS` — Comma-separated list of authorized chat IDs
- `PERMISSION_PORT` — IPC server port (default: 19275)

## Scheduled Messages / Cron Jobs

The bridge exposes a `/send-message` HTTP endpoint on the IPC server (localhost:19275) that allows external processes to inject messages into the active Claude session. The message flows through the same pipeline as Telegram messages — Claude processes it and the response streams back to Telegram.

**Endpoint**: `POST http://localhost:19275/send-message`

**Body**: `{"text": "your prompt", "chatId": "optional — defaults to first ALLOWED_CHAT_ID"}`

**Example** (one-shot curl):
```bash
curl -s localhost:19275/send-message -H @$HOME/.config/telegram-claude-bridge/ipc-header \
  -H 'Content-Type: application/json' \
  -d '{"text": "say hi to Mher"}'
```

**Setting up a recurring cron job with systemd timers** (Arch Linux, no cron installed):

1. Create a service file at `~/.config/systemd/user/<name>.service`:
```ini
[Unit]
Description=<description>

[Service]
Type=oneshot
ExecStart=/usr/bin/curl -s localhost:19275/send-message -H @%h/.config/telegram-claude-bridge/ipc-header -H "Content-Type: application/json" -d '{"text": "<your prompt>"}'
```

2. Create a timer file at `~/.config/systemd/user/<name>.timer`:
```ini
[Unit]
Description=<description> (timer)

[Timer]
OnCalendar=*-*-* 09:00:00
Persistent=true

[Install]
WantedBy=timers.target
```

3. Enable and start:
```bash
systemctl --user daemon-reload
systemctl --user enable --now <name>.timer
```

**OnCalendar examples**: `*-*-* 09:00:00` (daily 9am), `Mon *-*-* 09:00:00` (Mondays 9am), `*-*-* *:00,30:00` (every 30 min)

**Management**:
- List timers: `systemctl --user list-timers`
- Stop: `systemctl --user stop <name>.timer`
- Disable: `systemctl --user disable <name>.timer`
- Remove: stop + disable, then delete the `.service` and `.timer` files, run `systemctl --user daemon-reload`

## systemd Service

The bridge can run as a systemd user service for auto-start on login and auto-restart on crash. See the "Running as a systemd service" section in README.md for setup. Key commands:

- `systemctl --user status telegram-claude-bridge` — check status
- `systemctl --user restart telegram-claude-bridge` — restart after code changes
- `journalctl --user -u telegram-claude-bridge -f` — tail logs

## Known Issues

- **Sensitive file edits blocked in headless mode** — The bridge runs `claude -p` (headless). Claude Code has an internal sensitive file gate (for `.zshrc`, `.bashrc`, `.env`, etc.) that is separate from PreToolUse hooks. Even when the hook returns "allow" (user tapped Allow on Telegram), Claude Code's internal check auto-denies because there's no terminal UI to show the second confirmation prompt. This does NOT happen in interactive terminal Claude Code. Workaround: use Python or Bash to edit sensitive files directly (bypasses Claude Code's Edit/Write tools). May be a Claude Code bug worth filing.

## Security

- **IPC auth**: every request to the localhost IPC server (port 19275) must send `X-Bridge-Token`. The token is created on first start in `~/.config/telegram-claude-bridge/ipc-token`, next to a ready-made header file `ipc-header` (both 600, dir 700). Send it with `curl -H @~/.config/telegram-claude-bridge/ipc-header` so the token never appears in argv / `ps`. Requests whose `Host` is not `127.0.0.1:19275` or `localhost:19275` are rejected (DNS rebinding), as are bodies over 4 MB. This blocks web pages (CSRF) and other local users from injecting prompts.
- **Bridge-only permission rules**: "Always allow" rules live in `~/.config/telegram-claude-bridge/permissions.json`, not in `~/.claude/settings.local.json`, so broad rules from interactive Claude use never silently apply to messages arriving by chat.
- **No "Always" for code-exec tools**: `Bash`, `Write`, `Edit`, `MultiEdit`, `NotebookEdit` and `Agent` can be allowed once or for the session, never permanently. An "Always" on one of them is applied as "Session", and such entries in the permissions file are ignored.
- **Fails closed**: the hook denies on a missing token, timeout or any IPC error. Hook payloads are not logged (tool input can hold secrets).
- **Recipient allowlist**: `/send-message` only deliver to allowlisted chat IDs.
- **Per-process session binding**: each spawned Claude process gets a random `BRIDGE_SESSION_TOKEN` (env), mapped to its chat. The hook and `send-image.sh`/`send-voice.sh` send it as `X-Bridge-Session` (via a bash process-substitution header, so it is not in argv). `/permission`, `/send-image` and `/send-voice` route by that binding, never by "whichever chat is active", and a permission button only counts from the chat the prompt was sent to. Requests without a valid token are denied (`/permission`) or refused with an error (`/send-*`), including interactive sessions that reach the hook through the repo's `.claude/settings.json`.
- **Full input on every prompt**: the permission prompt shows the complete tool input (no per-field truncation). If it does not fit in one Telegram message, the whole input is sent first as an attached `.txt` file. Bidi-override and zero-width characters are shown as `<U+XXXX>`.
