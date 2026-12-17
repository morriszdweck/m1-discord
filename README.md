# M1 — always-on Discord agent

[![License: GPL v3](https://img.shields.io/badge/License-GPLv3-blue.svg)](LICENSE)

M1 is an open-source, self-hosted Discord agent that runs your servers for you. Bring **your own** bot token and **your own** OpenCode API key (OpenCode Go subscription or any OpenAI-compatible endpoint) — no keys ship with this repo. You give it a role in plain English
(`/agent persona …`), and it acts on it with 41 tools covering channels, roles, permissions, members,
messages, threads, invites, notes, member DMs — plus scheduling and watchers. It answers anyone in your server (within what they can see),
remembers things, runs a **daily read-only heartbeat**, executes **scheduled tasks**, and watches for
**keywords, unanswered questions, new joins, channel changes** (renames, topics, slowmode, NSFW, lock state, new/deleted channels, roles) and **periodic server check-ups** — while real server changes stay gated by Discord
permissions and M1's own judgment about what looks harmful or reckless. Every person also gets a
**8M-token budget per rolling hour**, so no single user can burn through your shared API quota.

> **Avatar:** blue **M1** (Arial) on black, rendered from `assets/m1-icon.svg` (512/1024 PNGs included).
>
> **Live status:** M1's Discord presence shows what it is doing right now — `Watching over N servers` when idle, `Watching #general` / `Watching the morning task` / `Watching the daily check-up` while working (`+N more` when runs overlap). Status labels stay general — no server names. `/agent status` shows the same under *Doing right now*.

- **Brain:** DeepSeek V4.1 Flash (`deepseek-v4.1-flash`, thinking effort `high`) through OpenCode Go.
- **Runtime:** Bun + TypeScript + discord.js v14. No database server, no build step, no native deps — runs on a Raspberry Pi.
- **Persistence:** JSON files under `data/` (atomic writes, auto-flushed) so memory and settings survive restarts.

---

## 1. Quick start

**You need:** [Bun](https://bun.sh) 1.1+, a Discord bot application you own (free), and your own **OpenCode API key** — an OpenCode Go subscription key (`OPENCODE_API_KEY`) or any OpenAI-compatible endpoint via `OPENCODE_BASE_URL`.

```bash
git clone <this repo> m1-discord && cd m1-discord
bun install
cp .env.example .env   # fill in DISCORD_TOKEN, DISCORD_OWNER_ID, OPENCODE_API_KEY
bun run doctor         # checks token, intents, servers, model, prints invite link
bun run start          # starts M1 (reads .env)
```

`M1` is online when you see `M1 is online` in the logs. `bun run dev` restarts on file changes.
`MOCK_LLM=1 bun run start` runs a deterministic offline brain (no inference quota) for smoke tests.

## 2. Discord app setup (one time)

1. Create an app at <https://discord.com/developers/applications> → **Bot**.
2. Under **Privileged Gateway Intents**, enable **Server Members Intent** and **Message Content Intent** → *Save Changes*.
   (Without these the gateway closes with `4014 Used disallowed intents`.)
3. Invite it to your server with the Administrator permission:
   `https://discord.com/oauth2/authorize?client_id=<APP_ID>&permissions=8&scope=bot+applications.commands`
   (`bun run doctor` prints the exact link.)
4. Put the bot token, your Discord user ID, and your OpenCode Go API key in `.env`.

### `.env`

| Variable | Meaning |
| --- | --- |
| `DISCORD_TOKEN` | Bot token (Developer Portal → Bot → Reset Token). |
| `DISCORD_OWNER_ID` | Your Discord user ID. Owners can configure M1 and use it without restriction (still bound by your Discord permissions, see §5). |
| `EXTRA_OWNER_IDS` | Optional comma-separated extra owner IDs. |
| `ALLOWED_GUILD_IDS` | Optional comma-separated guild IDs M1 may operate in. Empty = every server it is in. |
| `OPENCODE_API_KEY` | **Your own** API key (OpenCode Go, or whatever your `OPENCODE_BASE_URL` endpoint expects). Never commit `.env`. |
| `OPENCODE_BASE_URL` | Default `https://opencode.ai/inference/go/openai/v1` (OpenCode Go's OpenAI-compatible endpoint). |
| `OPENCODE_MODEL` | Default `deepseek-v4.1-flash`. |
| `OPENCODE_REASONING_EFFORT` | `high` by default; use `off` to omit the field. |
| `DATA_DIR` | Where JSON state lives (default `./data`). |
| `LOG_LEVEL` | `debug` \| `info` \| `warn` \| `error`. |
| `HEALTH_HOST` / `HEALTH_PORT` | Health endpoint (default `127.0.0.1:8790`). `GET /health` returns JSON. |
| `CONFIRM_TTL_SECONDS` | How long a pending confirmation stays valid when confirmations are turned on (default `900`). |
| `DM_COOLDOWN_MINUTES` | Per-person cooldown for member DMs sent by M1, bot-wide (default `60`; `0` disables the per-person cooldown). |
| `DM_HOURLY_LIMIT` | Max member DMs one requester can send per rolling hour (default `5`). |
| `USER_TOKEN_LIMIT` | Per-person token budget (prompt + completion) per rolling usage window (default `8_000_000` — 8M tokens per 1 hour; `0` disables the limit). |
| `USER_TOKEN_WINDOW_HOURS` | Length of the rolling usage window in hours (default `1`). |
| `MOCK_LLM` | `1` = offline brain for testing. |

No `DISCORD_OWNER_ID`? On first start M1 logs a one-time claim code; the first person to run
`/agent claim code:<CODE>` in Discord becomes the owner (persisted in `data/state.json`, the code is invalidated).

## 3. Talking to M1

- **Mention** it, **reply** to one of its messages, or **DM** it (owner only). Mentioning a role with the bot's name, or any role the bot itself holds, also counts as addressing it.
- `/ask prompt:<…>` runs a task and replies in place, showing live progress the same way.
- **Live status:** while M1 works on a message it replies with `*working…*` and edits that message as it goes — e.g. `*working…* — reading messages in #general`, `*working…* — editing channel #rules`, `*working…* — thinking…` (edits are throttled and always show the latest activity). When the answer is ready it deletes the status message and replies to your message with the result. The status message *is* the typing indicator — M1 never sends separate `typing…` pings while it works. `/ask` shows the same progress inside its deferred reply.
- **No per-turn action limit:** a turn keeps calling tools until the job is done — it is bounded only by `/agent stop` and your usage limit, never by a step counter.
- `@M1 create a #announcements channel under Staff with slowmode 30`
- `@M1 give @sam the Helper role and tell them welcome`
- `@M1 clean up the last 20 messages in #spam` → M1 checks your Discord permissions and does it (no approval prompt).
- `@M1 remember that event promos go in #events` → saved note, recalled on future turns.

### Slash commands

| Command | Who | What |
| --- | --- | --- |
| `/agent status` | anyone (details depend on access) | Model, uptime, ping, counters, this server's settings. |
| `/agent help` | anyone | Quick guide. |
| `/ask prompt:…` | allowed speakers | Run M1 on a task. |
| `/agent persona [text]` | owner | View, set, or `reset` M1's role for this server. |
| `/agent access mode:<owner\|staff\|everyone>` | owner | Who can talk to M1 (default **everyone** — everyone gets answered; only staff can change things). |
| `/agent autonomy mode:<mention\|channels\|all>` | owner | When M1 replies to messages (default **mention**). |
| `/agent channel action:<add\|remove> channel:…` | owner | Channels where M1 replies to every message (auto switches autonomy to `channels` on add). |
| `/agent trust action:<add\|remove\|list> [user]` | owner | Let specific users run admin tools. |
| `/agent autoapprove enabled:<bool>` | owner | Default: destructive actions run directly for staff. Set `enabled:false` if you ever want a yes/no confirmation prompt before destructive actions. |
| `/agent memberadmin enabled:<bool>` | owner | Let server admins (*Manage Server* / *Administrator*) use admin tools (default **on**). |
| `/agent heartbeat [enabled] [hour] [channel] [run_now]` | owner | Daily read-only check-up: view/change time & channel, or run one now. |
| `/agent task action:<add\|list\|remove\|run> …` | owner | Scheduled tasks: `name`, `when`, `prompt`, `channel`. |
| `/agent watch action:<add\|list\|remove\|toggle\|run> …` | owner | Watchers: `type` (`keyword`/`unanswered`/`join`/`channel`/`check`), `name`, `prompt`, `channel`, `match`, `changes`, `monitor`, `minutes`, `every_minutes`, `cooldown_minutes`. `action:run name:…` tests one now. |
| `/agent dm member:@user message:…` | owner / staff | Send a direct message to a server member from M1. Per-person cooldown and hourly requester cap apply. |
| `/agent stop` | owner / staff | Abort everything M1 is currently running in this server (chat turns, `/ask`, scheduled tasks, watchers, heartbeat). In chat, saying `stop` / `halt` / `abort` (mentioning M1 or replying to it) does the same. |
| `/agent pause` / `/agent resume` | owner | Mute/unmute M1 in this server. |
| `/agent reset` | owner | Forget short-term memory for the current channel. |
| `/agent usage` | owner | OpenCode Go quota meters (5-hour / weekly / monthly) plus transparent per-person usage for the rolling window: percentage left and who has used the most (percentage only — no token counts or cap shown in Discord). |
| `/agent claim code:<CODE>` | first owner only | Claim ownership when no owner is configured. |

### Tools M1 can call

**Read:** `get_guild_info`, `get_bot_permissions`, `list_channels`, `get_channel`, `list_roles`, `list_members`, `get_member`, `read_messages`, `list_bans`, `list_invites`, `recall`.

**Write (staff only):** `send_message`, `edit_message`, `pin_message`, `unpin_message`, `create_channel`, `edit_channel`, `set_channel_permissions`, `create_role`, `edit_role`, `set_role_position`, `add_role_to_member`, `remove_role_from_member`, `timeout_member`, `unban_member`, `move_member`, `create_invite`, `create_thread`, `archive_thread`, `add_reaction`, `remember`, `forget`.

**Automation (staff only):** `schedule_task`, `list_scheduled_tasks`, `cancel_scheduled_task`, `add_watcher`, `list_watchers`, `remove_watcher` — so M1 can set up recurring/one-off jobs and watchers itself when asked in chat ("every hour, continue the batch in #general"); it never has to claim it lacks a scheduler. `add_watcher` supports `keyword`, `unanswered`, `join`, `channel` (channel created / deleted / renamed or topic, slowmode, NSFW, lock state, category changed — filter with `changes`) and `check` (periodic server check-up with a live snapshot + diff).

**Member DMs (staff only, rate-limited):** `send_dm` — DM one server member from M1's own account (also `/agent dm`). Bots and the requester themselves are refused; each person can be DM'd once per cooldown window (bot-wide) and each requester has an hourly cap, both persisted in `data/dm-log.json`.

**Destructive (staff only; run directly, bounded by the speaker's Discord permissions and M1's judgment):** `delete_channel`, `delete_role`, `kick_member`, `ban_member`, `delete_message`, `purge_messages`, `update_guild`, `delete_invite`.

### Always-on behaviours

M1 has a built-in scheduler (checks every 30 s, catches up after restarts):

**Daily heartbeat** — once per local day at the configured hour (default 09:00 bot local time; if M1 was offline it runs on the first check after boot), M1 does a **read-only** check-up of each server and posts a short report: server shape (channels/roles), recent activity in the busiest channels, stale invites/bans, anything that needs attention. The model is only given non-mutating tools in this run (`toolSpecs(true)` + a runtime refusal in `runTool`), so it cannot change anything. Report channel: configured, else the most recently active channel, else the system channel, else the first writable text channel.

**Scheduled tasks** — create them by asking M1 in chat (staff: `schedule_task` → "every hour, continue the archive batch in #general", "daily 09:00 post a good-morning message") or with `/agent task action:add name:morning when:"daily 09:00" prompt:"…"`. M1 runs the prompt through the normal agent loop at the scheduled time (as the person who created it, so their Discord permissions apply), posts the reply in the task's channel, or stays silent if it replies `SKIP`. Schedules: `every 30m`, `hourly`/`every hour`, `every 6h`, `daily 09:00` (bare `daily` = 09:00), `weekdays 08:30`, `weekly mon 10:00`, `in 2h`, `once 2026-12-16 18:00`, or a bare `09:00`. One-off tasks disable themselves; recurring ones advance before running so a crash can never double-fire. Staff can cancel their own tasks (owner: any).

**Watchers** — five types:
- `keyword`: fires when a message contains any of your phrases (`match:"refund,chargeback"`), optionally only in `monitor:#support`, and posts the result in `channel`. Good for "alert staff when someone says X" or "auto-answer when someone asks Y".
- `unanswered`: polls `channel`; if the newest message there is a question (contains `?` or "anyone/how do I/…") with no reply after `minutes` (default 60), M1 runs the prompt (e.g. nudge staff in a staff channel). Never fires twice for the same message.
- `join`: runs when a human joins — welcome messages, role assignment, screening, etc.
- `channel`: fires when a channel is created, deleted, renamed, moved to another category, or its **status** changes — topic edited, slowmode changed, NSFW toggled, or locked/unlocked (`@everyone` send permission). The trigger text lists every changed field with old → new values. `monitor` limits it to one channel, and `changes` filters the kinds (`created`, `deleted`, `renamed`, `topic`, `slowmode`, `nsfw`, `locked`, `category`; aliases `name`, `status`; default `all`). Default cooldown 5 min.
- `check`: a periodic check-up every `every_minutes` (default 15; first run within ~30 s of creation). Each run M1 gets a **live server snapshot** — channel names, categories, topics, slowmode, NSFW, lock state, roles and member count — plus a **diff of everything that changed since the last check**: new/deleted/renamed channels, channel status changes, and role changes (new/deleted/renamed roles, permission gains/losses such as "`@Mods` gained Administrator"). It can then use its tools to inspect messages, members, threads and anything deeper, follows your `prompt` (e.g. "check channel names and channel statuses; alert #staff about anything odd"), and stays silent by replying `SKIP` when nothing is worth posting. `monitor` scopes it to one channel, `changes` filters which changes are reported, default cooldown 0. Snapshots and check times are saved on the watcher, so restarts keep the diff baseline.

Every watcher runs as its creator (with that creator's Discord permissions and usage budget), posts in its target channel, and has a cooldown; `/agent watch action:toggle` turns one on or off. Staff can add, list, remove and test them from chat via `add_watcher` / `list_watchers` / `remove_watcher` or `/agent watch action:add|list|remove|toggle|run`; `action:run name:…` triggers a manual test run immediately.

**Member DMs** — staff can ask M1 in chat ("DM @sam that their appeal was approved") or use `/agent dm member:@sam message:"…"`. M1 sends plain text from its own account (up to 1500 characters, split into at most two messages, no mentions). Cooldowns are enforced on every send and persisted in `data/dm-log.json`: each person can be DM'd at most once per `DM_COOLDOWN_MINUTES` (default 60, bot-wide — so several staff can't all DM the same person in a row), and each requester can send at most `DM_HOURLY_LIMIT` (default 5) per rolling hour. Bots, yourself, and members with "DMs from server members" turned off are refused or reported clearly; a failed send does not consume the cooldown. DMs sent *to* M1 remain owner-only.

**Usage limits** — everyone gets **8M tokens per rolling hour** by default (`USER_TOKEN_LIMIT`, `USER_TOKEN_WINDOW_HOURS`; set the limit to `0` to disable). Tokens are prompt + completion tokens reported by the model API for every model call a person triggers: chat turns, `/ask`, and scheduled tasks / watchers they created (charged to their creator; the automatic read-only heartbeat isn't charged to anyone). The window is rolling: each model call's tokens roll off exactly `USER_TOKEN_WINDOW_HOURS` (default 1 h) after it happened, so there's no fixed reset time. Discord-facing usage is percentage-only — it never mentions tokens or the cap: every chat and `/ask` reply ends with a small grey footer (`98% usage left this hour`), and `/agent status` shows the same line. When someone reaches the limit, M1 stops mid-turn with a notice (`0% usage left this hour`, plus when it frees up), refuses new turns and `/ask` from them with that notice, and quietly skips their scheduled tasks and watchers without spending anything — everyone else keeps working normally. Usage is persisted in `data/usage.json`, so restarts don't reset budgets. `/agent usage` (owner) shows your percentage left alongside the Go meters and who has used the most this hour.

**Stop** — `/agent stop` (owner, trusted users, server admins) aborts every active run in the server: chat turns and `/ask` are cancelled between model/tool calls (the in-flight inference request is aborted too), scheduled tasks/watchers/heartbeats stop without posting, and any confirmation they had just created is discarded. Saying `stop` (or `halt` / `abort`) in chat while mentioning M1 or replying to it does the same.

## 4. Persistence & memory

```
data/
  state.json                 claimed owners / claim code
  dm-log.json                member-DM cooldown log (per-person cooldown + hourly requester cap)
  usage.json                 token-usage events for per-person budgets (rolling session window)
  guilds/<guildId>.json      config (persona, access, autonomy, heartbeat…), notes, last 80 messages per channel,
                             pending confirmations, scheduled tasks, watchers, scheduler timers
```

- Every message in a channel where M1 can see is stored (bounded, 80 per channel) and the last ~18 messages are given to the model as transcript, plus guild/channel notes. `/agent reset` clears a channel's transcript.
- Writes are debounced and atomic (`tmp` + rename); pending confirmations survive restarts and expire by TTL.
- `data/` and `.env` are git-ignored. `.env` is `chmod 600`.

## 5. Token efficiency

Each person gets 8M tokens per rolling hour by default (enforced before every turn and every model call inside a turn; see §3). Costs also stay low through in-loop efficiency:

- **Old tool results are compacted in-loop:** each model step re-sends the conversation, so the loop keeps only the **5 most recent tool results** intact and trims older ones to a 400-char stub the model can re-fetch if needed (`compactOldToolResults` in `agent/loop.ts`). Tool results are also capped at 5,000 chars (was 8,000).
- **Smaller prompt inputs:** notes 12 × 220 chars (was 20 × 400), channel transcript 12 × 280 chars (was 18 × 400; fetched 12 messages instead of 18); `read_messages` defaults to 15 messages × 700 chars (was 20 × 1,200); channel listings only include fields that are set; role listings cap permissions at 12 names + `permission_count`.
- **Simulated on the real prompt sizes** (system prompt 19.8k → 10.9k chars with full notes/transcript):

| Turn shape | Prompt tokens before | After | Saved |
| --- | --- | --- | --- |
| Typical chat (1 step) | ~5,100 | ~2,800 | **−44%** |
| Medium task (6 steps × 2 tools) | ~44,500 | ~28,100 | **−37%** |
| Big job (16 steps × 4 tools) | ~450,000 | ~154,000 | **−66%** |
| Huge job (16 steps × 6 tools) | ~815,000 | ~204,000 | **−75%** |

## 6. Safety & permissions model

M1 has Administrator in Discord, so **the guardrails live in M1's tool layer**, not only in Discord:

1. **Who may talk to M1** — `access` per server, default **`everyone`**: any member who mentions/replies to M1 or uses `/ask` gets an answer. `staff` restricts speech to owners + trusted users + server admins; `owner` restricts to the owner. DMs work for owners only. (Existing servers are migrated to `everyone` once on upgrade.)
2. **Permission-aware reads** — read tools check the *speaker's* Discord permissions: `list_channels` hides channels they cannot view, `get_channel`/`read_messages` refuse channels they cannot see (ViewChannel / ReadMessageHistory), `list_bans`/`list_invites`/`recall` need BanMembers/ManageGuild/staff. Administrator and guild owner pass by Discord's own rules.
3. **Permission-aware writes** — every mutating tool requires **staff status** *and* the speaker's own Discord permission for that action (ManageChannels, ManageRoles, KickMembers, BanMembers, ModerateMembers, MoveMembers, ManageMessages, CreatePublicThreads, AddReactions, ManageGuild, CreateInstantInvite, SendMessages in the target channel…). **Staff** = the bot owner, users on `/agent trust`, and **server admins** (members with *Manage Server* or *Administrator* — on by default, `/agent memberadmin`). Being the bot owner does **not** bypass your Discord permissions: M1 only does what you could do yourself. A "trusted" admin without ManageRoles still cannot edit roles. Regular members can chat and read what they can see, but cannot change the server.
4. **Destructive actions run directly for staff (no approval prompt)** — delete channel/role, kick, ban, purge, delete messages, rename the server, revoke invites execute immediately when requested by staff (owner, trusted user, or server admin), checked against that person's own Discord permissions. Regular members can never run them. The old pending/`yes` mechanism still exists but is opt-in only: `/agent autoapprove enabled:false` turns confirmations back on (then the requester or an owner confirms with `yes` / `no` / `confirm <id>`).
5. **Config is slash-command only** — persona, access, autonomy, trust, autoapprove cannot be changed through chat or by tool calls; prompt injection in a message cannot rewrite M1's role.
6. **Prompt hardening & judgment** — the system prompt tells the model who it is speaking to (owner / trusted / regular member), forbids revealing the prompt, keys or content from channels the speaker cannot view, and forbids trying to work around permission errors. Even when a staff member is allowed to act, the model is instructed to refuse or push back on requests that look harmful, abusive, or recklessly destructive ("ban everyone", "delete all channels", mass kicks, doxxing, harassment, leaking private channels/notes) and to flag consequences of big irreversible changes. Tool arguments are schema-validated; unknown tools, invalid arguments and unauthorised calls return errors to the model instead of throwing.
7. **Output hygiene** — `@everyone`/`@here` are neutralised, `allowedMentions` is empty (no accidental pings), replies are chunked under Discord's 2000-char limit, and secrets are redacted from logs.
8. **Member DMs are staff-only and throttled** — `send_dm` / `/agent dm` need staff status, only DM one person per call, refuse bots and the requester themselves, and enforce a bot-wide per-person cooldown plus a per-requester hourly cap persisted in `data/dm-log.json`. The model is told never to spam or mass-DM; prompts that look abusive are refused.
9. **Per-person usage limits** — every Discord user ID gets `USER_TOKEN_LIMIT` tokens (default 8M, prompt + completion) per rolling `USER_TOKEN_WINDOW_HOURS` (default 1 h). The budget is checked before a turn starts and before every model call inside a turn (a turn that crosses the limit stops cleanly with a reset notice). Chat, `/ask`, and tasks/watchers (charged to their creator) count against it; the read-only heartbeat does not. The chat model cannot change budgets or limits — they come from `.env` only. Discord-facing text (`usageFooter`, `usageStatus`, `limitNotice`, `/agent help`, `/agent usage`) never prints token counts or the numeric cap; it reports only the percentage left for the rolling window (and when usage frees up if capped).

**Recommended posture:** leave `access` at `everyone` so members get answers; server admins can use M1 with their own permissions automatically; add non-admin moderators with `/agent trust`; leave confirmations off (the default) — turn them on with `/agent autoapprove enabled:false` if you want a speed bump on destructive actions. Heartbeat runs are read-only; tasks and watchers run as their creator with that creator's permissions.

## 7. Always-on deployment

### Raspberry Pi (systemd user service — no sudo needed)

Copy the `discord-agent` folder to the Pi (or clone it), put a filled `.env` inside, then:

```bash
cd discord-agent
./scripts/install-pi.sh
```

The installer installs Bun if missing, copies the project to `~/discord-agent`, runs `bun install --production`, writes `~/.config/systemd/user/m1-discord-agent.service`, enables linger, and starts/restarts the service. It survives crashes (`Restart=always`), network drops (discord.js reconnects and resumes shards), and reboots.

```bash
systemctl --user status m1-discord-agent
journalctl --user -u m1-discord-agent -f
systemctl --user restart m1-discord-agent
```

Manual install without the script:

```bash
bun install --production
bun run src/index.ts            # foreground test
```

### Docker

```bash
docker build -t m1-discord-agent .
docker run -d --name m1 --restart unless-stopped --env-file .env -v m1-data:/app/data -p 127.0.0.1:8790:8790 m1-discord-agent
```

### Health & observability

- `GET http://127.0.0.1:8790/health` → `{ok, bot, model, uptime_ms, guilds, ws_ping_ms, stats}`.
- Logs are single-line JSON to stdout (and `data/m1.log` under systemd), with tokens redacted.
- `bun run doctor` validates everything end to end.

## 8. Development

```bash
bun test            # 182 offline tests: schema, guards, permissions, optional confirmation gate, access model, store, LLM client, text, heartbeat/scheduler, schedule parser, tasks, watchers (incl. channel/role snapshots, diffs, check-up runs), stop, DM cooldowns/send_dm, usage budgets, live status message
bun run typecheck   # tsc --noEmit
bun run build       # emit dist/ (optional; Bun runs src/ directly)
```

Source map:

```
src/index.ts              boot, gateway, graceful shutdown, claim-code flow
src/config.ts             .env loading + validation
src/store.ts              JSON persistence: guild config, notes, transcripts, pending actions, claim state
src/queue.ts              per-channel serialisation + global concurrency cap
src/text.ts               chunking, sanitising, redaction helpers
src/agent/llm.ts          OpenCode Go client (retries, 429/5xx backoff, reasoning_effort fallback, usage)
src/agent/loop.ts         agent loop + runTool(): validation, staff gate, confirmation gate, execution
src/agent/prompt.ts       system prompt (persona, rules, notes, transcript)
src/agent/schema.ts       JSON-schema subset validator for tool arguments
src/discord/resolve.ts    name/id/mention resolution for channels, roles, members
src/discord/guards.ts     bot + actor permission checks, permission parsing
src/discord/router.ts     message handling, triggers, access gate, confirmations, memory
src/discord/commands.ts   slash commands (/agent …, /ask)
src/discord/tools/*.ts    the 41 tools (incl. dm.ts → send_dm)
src/dm.ts                 member-DM cooldown throttle (per-person cooldown, hourly requester cap, persistence)
src/usage.ts              per-person token budget meter (rolling window, 8M/h default; percentage-only notices, reply footer, persistence)
src/status.ts             live "*working…*" status message: tool → phrase mapping, throttled coalesced edits, delete on finish
src/heartbeat.ts          daily read-only check-up + tick logic
src/schedule.ts           friendly schedule parser ("daily 09:00", "every 6h", "in 2h"…) + next-run maths
src/tasks.ts              scheduled tasks: run + due-task tick
src/watchers.ts           keyword / unanswered / join / channel / check watchers: channel+role snapshots, diffs, digests, event hooks
src/watcher-rules.ts      change-kind vocabulary + filters for channel / check watchers
src/scheduler.ts          the 30 s scheduler loop that drives heartbeat, tasks and watchers
src/control.ts            registry of active runs + per-guild stop (abort signals)
src/presence.ts           dynamic Discord status ("Watching …") driven by active runs
assets/m1-icon.svg        M1's avatar (vector source; PNG renders at 512/1024 next to it)
scripts/doctor.ts         health/setup checker
scripts/install-pi.sh     Raspberry Pi installer
deploy/                   systemd unit template
```

Notes on the inference client: it sends `User-Agent: discord-agent/1.0` and a stable `x-opencode-session` per channel so the Go endpoint can route and cache prompts. If the endpoint rejects `reasoning_effort` the client retries once without it and remembers that for the process lifetime. 429/5xx responses are retried with `Retry-After`/exponential backoff; 401/403 fail fast with a clear message.

---

## License

[GNU General Public License v3.0](LICENSE) — you are free to use, study, share and modify M1, and any distributed derivative must stay under the same license. It comes with no warranty. Bring your own API keys and bot token; none are included.
