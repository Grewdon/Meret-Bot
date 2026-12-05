# Social alerts bot

A small Discord bot that announces your new videos, livestreams and social posts.
It runs on GitHub Actions or on a machine you own — no database, no dependencies —
and posts as your own Discord bot.

Every 10 minutes a scheduled workflow checks the sources in `config.json`, compares
them with what it has already announced in `state.json`, and posts anything new to
Discord as a rich embed with thumbnail, title, link and timestamp.

GitHub can't keep a long-running bot process alive, so instead of holding a Discord
gateway connection the bot polls feeds on a schedule and pushes messages over the
Discord REST API. In practice the alert arrives within a few minutes of you posting,
and you never pay for hosting.

## Setup

1. **Set up the Discord bot.** At <https://discord.com/developers/applications>, open
   your application → *Bot* → **Reset Token** and copy the token. Then invite the bot
   to your server with the `bot` scope and *View Channels*, *Send Messages*, *Embed
   Links* permissions. Keep the token for step 4; it posts as the bot's own name and
   avatar. (A webhook is the alternative — see below — but it posts under a webhook
   identity, not your bot.)

2. **Fill in `config.json`** with your own sources (see below) and delete the rows
   you don't use.

3. **Push this folder to a GitHub repository.** A public repo is recommended: Actions
   minutes are unlimited there, and a 10-minute schedule would use up the free
   private-repo quota quickly.

4. **Add the secrets.** Repo → *Settings → Secrets and variables → Actions →
   New repository secret*: `DISCORD_BOT_TOKEN` (the token from step 1) and
   `DISCORD_CHANNEL_ID` (Discord → *Settings → Advanced → Developer Mode*, then
   right-click the target channel → **Copy Channel ID**).

5. **Run it once.** *Actions* tab → enable workflows → *Social alerts* →
   *Run workflow*. The first run for each source only records what already exists,
   so it won't dump your whole backlog into the channel. Run it again with the
   **test** input checked (or `--test` locally) to confirm the bot can post.

After that it runs on its own. To preview what would be posted without sending
anything, run the workflow with the **dry_run** input checked and read the log.

## config.json

```json
{
  "brand": "Your Name",
  "maxPerRun": 5,
  "sources": [
    { "id": "twitch", "kind": "twitch", "name": "Twitch", "handle": "yourtwitchlogin", "mention": ["<@&ROLE_ID>"] },
    { "id": "youtube", "kind": "youtube", "name": "YouTube", "handle": "@yourchannel", "mention": ["<@&ROLE_ID>"] },
    { "id": "x", "kind": "social", "name": "X", "url": "https://fxtwitter.com/yourxhandle/feed.xml" },
    { "id": "instagram", "kind": "social", "name": "Instagram", "url": "https://rss-bridge.org/bridge01/?action=display&bridge=InstagramBridge&context=Username&u=yourinstagram&format=Atom" },
    { "id": "bluesky", "kind": "social", "name": "Bluesky", "url": "https://bsky.app/profile/you.bsky.social/rss" }
  ]
}
```

| Field | Applies to | Meaning |
| --- | --- | --- |
| `id` | all | Unique short name, used in logs and `--source`. |
| `kind` | all | `youtube`, `twitch`, `social` or `rss`. Sets the emoji, colour and footer text. |
| `name` | all | Label shown in Discord. Defaults to `id`. |
| `handle` | youtube, twitch | YouTube `@handle` (or channel URL), or your Twitch login. |
| `url` | social, rss, youtube | RSS/Atom feed address. For YouTube you can use a feed URL instead of a handle. |
| `mention` | all | Optional ping added above the embed: `@everyone`, `<@USER_ID>` or `<@&ROLE_ID>`. Use an array to ping several roles at once, e.g. `["<@&123…>", "<@&456…>"]`. |
| `channel` | all | Optional channel id to send this source's alerts somewhere other than `DISCORD_CHANNEL_ID`. The bot needs *View Channels* and *Send Messages* there. |
| `color` | all | Optional embed colour as a number, e.g. `10181046`. |
| `maxPerRun` | all | Optional cap on items announced per check (max 10). |
| `maxAgeDays` | all | Ignore items older than this many days instead of announcing them. Old posts found in a feed window are recorded as seen silently. Top-level default, overridable per source. |
| `announceOnFirstRun` | all | `true` posts the newest existing item the first time a source is added. Off by default so the bot doesn't spam old posts. |

Top-level `brand` is appended to each embed's footer; top-level `maxPerRun` is the
default per-source cap.

### Where to get feed URLs

| Platform | What to use |
| --- | --- |
| Twitch (live alerts) | `"kind": "twitch", "handle": "yourlogin"` plus the Twitch credentials below. |
| YouTube | `"kind": "youtube", "handle": "@yourchannel"`. No API key needed. |
| X (Twitter) | `https://fxtwitter.com/<handle>/feed.xml` |
| Instagram | `https://rss-bridge.org/bridge01/?action=display&bridge=InstagramBridge&context=Username&u=<user>&format=Atom` |
| Bluesky | `https://bsky.app/profile/<handle>/rss` |
| Anything else | Any RSS/Atom URL you already have: a blog's `/feed`, a podcast, a newsletter. |

X and Instagram have no official feeds, so the URLs above go through two free
public bridges. Both work today but they are volunteers' services: if one starts
answering an error, the run logs will say so and the other sources keep working.
If you'd rather not depend on them, point the `url` at any feed you control.

### Archipelago rooms

`config.json` can also follow [Archipelago](https://archipelago.gg) multiworld rooms —
the room-tracking half of
[ArchipelagoSphereTracker](https://github.com/Etsuna/ArchipelagoSphereTracker), ported
into this bot's config → state → Discord pipeline. Add a top-level `archipelago` array:

```json
{
  "brand": "Your Name",
  "archipelago": [
    {
      "id": "grewdon-room",
      "url": "https://archipelago.gg/room/4e2557e0c8e2476f",
      "name": "Grewdon's multiworld",
      "mention": ["<@&ROLE_ID>"],
      "channel": "938543159405850636",
      "events": ["items", "goals", "hints", "port"]
    }
  ]
}
```

| Field | Meaning |
| --- | --- |
| `id` | Unique short name, used in logs and `--source`. |
| `url` | The room page, exactly `https://host/room/<id>` — no query string or credentials. |
| `name` | Label in the embed's header. Defaults to `id`. |
| `mention` | Optional ping, same syntax as a source `mention`. |
| `channel` | **Required.** Channel id these updates go to. Rooms never fall back to `DISCORD_CHANNEL_ID`, so multiworld traffic can't land in your media channel by accident. Needs `DISCORD_BOT_TOKEN` (a webhook can only post to its own channel). |
| `events` | Which updates to post: `items`, `goals`, `hints`, `port`. All by default. |

A room without a `channel` is a config error, not a fallback: the bot refuses to
start the check rather than posting into `DISCORD_CHANNEL_ID`, so a room block copied
from the example can never spill into the media channel.

What lands in Discord: items received since the last check (with the item, the
receiver, the location and who found it), players reaching their goal, new hints,
and a message when the room's port changes. One message per room per check, with one
embed per kind of news, so a busy room pings once.

The first check of a new room only records where the room stands; it never replays
the room's history. Like the feeds, this needs no game connection: it reads the public
WebHost APIs (`/api/room_status`, `/api/tracker`, `/api/static_tracker`), so an item
appears on the next check after the WebHost has written it. The WebHost caches tracker
data for a minute, which makes a five-minute `INTERVAL` sensible.

Tracking needs no .NET, Python or Archipelago install: it only reads those WebHost
APIs. The next section covers the companion that adds preparation and generation.

### Archipelago mode (prep and generation)

The room tracking above is Meret's own. Full **Archipelago mode** — `/organize-room`,
YAML validation, `/generate`, the web portal — is ArchipelagoSphereTracker's program,
so Meret runs it as a supervised companion **under the same bot token**: your server
still sees one bot.

```bash
bun run ast:setup        # downloads the companion into .ast/ (Linux x64, ~55 MB)
```

Then add this to `.env` and restart Meret:

```dotenv
ARCHIPELAGO_MODE=1
AST_DIR=.ast
```

- The companion starts with Meret, is restarted with backoff if it exits, logs with an
  `[ast]` prefix, and is stopped when Meret stops. `/health` gains an `archipelago`
  block (`state`, `pid`, `restarts`, `lastError`, `uptimeSeconds`), so a companion
  problem is visible without reading logs.
- Its first start downloads Archipelago itself (~350 MB) into `.ast/extern/` and
  generates YAML templates; slash commands appear once that finishes.
- Slash commands belong to Meret's application, so invite her with the
  `applications.commands` scope too (OAuth2 → URL Generator → scopes `bot` and
  `applications.commands`).
- `AST_DISCORD_TOKEN` gives the companion a separate bot identity instead of Meret's;
  `AST_LANGUAGE`, `AST_WEB_PORTAL` and `AST_WEB_PORT` pass through to it.
- Don't track one room in both places: if the companion follows a room, leave it out of
  Meret's `archipelago` array, or the channel gets two sets of updates.
- The companion is a glibc x64 build, so Archipelago mode does not run in the Alpine
  Docker image — use the systemd/host path for it. On Windows, unpack
  `ast-win-x64-<version>.zip` yourself and point `AST_DIR` at that folder.

### Twitch live alerts

Twitch has no RSS, so the bot uses the official Twitch API:

1. Go to <https://dev.twitch.tv/console/apps>, register an app (any name, OAuth
   redirect URL `http://localhost`), and copy its **Client ID**.
2. Click **New Secret** and copy the client secret.
3. Add both as repository secrets: `TWITCH_CLIENT_ID` and `TWITCH_CLIENT_SECRET`.

Without them, Twitch sources are skipped with a warning and everything else keeps
working.

### Live messages

A Twitch source keeps **one message per stream**. The run that finds you live posts
the card; each later run edits that same message in place, so the viewer count and
title stay current; and when the stream stops the bot edits it to
*Stream ended • 2h 14m*. A two-hour stream therefore leaves one message behind
instead of a start post and a stop post.

The message id is stored in `state.json`, so it survives between runs. If you delete
the card by hand, the bot posts a fresh one instead of failing. A `mention` pings
once, when the stream first goes live — edits never ping.

Stream-end detection needs two runs to notice, so expect the "ended" edit up to one
schedule interval after you stop.

### Stale items

Feeds re-shuffle their window, so a post you made years ago can suddenly appear as
"new" and get announced (and ping). `maxAgeDays` stops that: anything older than the
limit is marked as seen without posting. The limit is top-level and overridable per
source, and it defaults to off (`0`) if you leave it out.

### Pings

Each source can ping one or more roles, so followers of the platform that produced
the post are the ones notified:

```json
"mention": ["<@&ROLE_ID>"]
```

- The ping lives in the message content, on the same message as the embed.
- Only new posts ping. First runs, the live message's viewer-count refreshes and the
  "stream ended" edit never do.
- A batch is one message, so several new posts in one check ping once, not once each.
- The bot needs *Mention Everyone* in the channel to ping a role that is set to
  not-mentionable. Roles marked mentionable need no extra permission.

### Posting as the bot, or as a webhook

By default alerts are sent over the Discord REST API as your bot, so they carry its
name and avatar:

1. <https://discord.com/developers/applications> → your app → *Bot* → **Reset Token**,
   and copy the token (it is shown once).
2. Invite the bot: *OAuth2 → URL Generator*, scope `bot`, permissions
   *View Channels*, *Send Messages*, *Embed Links*, then open the generated URL.
3. Add secrets `DISCORD_BOT_TOKEN` and `DISCORD_CHANNEL_ID` (*Developer Mode* on,
   right-click the channel → *Copy Channel ID*).

If you would rather use a webhook (*Server Settings → Integrations → Webhooks*), add
`DISCORD_WEBHOOK_URL` and leave the bot secrets unset. A configured bot wins over a
webhook, so remove `DISCORD_BOT_TOKEN` if you want to switch back to a webhook.

## Running it locally

Node 20+ or Bun is enough — there is nothing to install.

```bash
cp .env.example .env      # then add DISCORD_BOT_TOKEN and DISCORD_CHANNEL_ID
bun src/index.js --test          # send a test alert
bun src/index.js --dry-run       # show what would be posted, change nothing
bun src/index.js                 # real run; writes state.json
bun src/index.js --source youtube  # only one source
```

With Node, use `node src/index.js` instead and pass `--env-file=.env`.
`bun` also reads `.env` automatically.

## Running it all day on your own server

The bot runs on GitHub Actions or on a box you own. For Docker, systemd timer,
plain loop and cron setups, see [docs/self-hosting.md](docs/self-hosting.md).

## How it works

- `src/index.js` — CLI: loads config and state, checks each source, posts new items.
- `src/feed.js` — fetches and parses RSS/Atom, and resolves YouTube handles to
  channel ids (cached in `state.json`).
- `src/xml.js` — a tiny XML reader for feeds, so there are no npm dependencies.
- `src/twitch.js` — Twitch Helix live-status checks.
- `src/discord.js` — builds the embeds, posts and edits them (with rate-limit retries).
- `src/archipelago.js` — reads Archipelago room/tracker data and diffs it between runs.
- `src/ast.js` — supervises Archipelago mode's companion process (optional).
- `scripts/ast-setup.js` — downloads that companion into `.ast/`.
- `state.json` — ids already announced plus the live message being tracked, committed
  back by the workflow.

The workflow commits `state.json` after each run, which is how the bot avoids
reposting the same video or stream. Don't edit it by hand unless you want to force
an announcement.

## Notes and limits

- GitHub's scheduled runs have a 5-minute minimum and can start several minutes
  late during busy periods; alerts typically arrive within ~10 minutes.
- GitHub disables scheduled workflows after 60 days without repository activity.
  Pressing *Run workflow* re-enables it, or commit anything now and then.
- YouTube's feed lists uploads and streams (including scheduled ones), but it doesn't
  say when a stream actually goes live — that's why precise live alerts use Twitch.
- Feeds update at their own pace; a brand-new post can take a few minutes to appear
  even if you run the bot immediately.
- The X and Instagram rows use free third-party bridges (FxTwitter and RSS-Bridge).
  They can go down or start rate-limiting without notice; a failed source only logs a
  warning and the rest keep running.

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| `HTTP 401` from Discord | The bot token was reset (or the webhook deleted) — copy the current value into the secret. |
| `HTTP 403` from Discord | The bot can't post in that channel: check it was invited and has *View Channels*, *Send Messages* and *Embed Links*. |
| `HTTP 404` from a feed URL | The handle or URL in `config.json` is wrong. |
| Workflow fails at the commit step | *Settings → Actions → General → Workflow permissions* must allow read **and write**. |
| Nothing posted after the first run | The first run only records existing items; you get alerts from the next new post on. |
| Twitch warning about credentials | Add `TWITCH_CLIENT_ID` and `TWITCH_CLIENT_SECRET`, or remove the Twitch source. |
