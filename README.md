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
    { "id": "bluesky", "kind": "social", "name": "Bluesky", "url": "https://bsky.app/profile/you.bsky.social/rss" }
  ]
}
```

| Field | Applies to | Meaning |
| --- | --- | --- |
| `id` | all | Unique short name, used in logs and `--source`. |
| `kind` | all | `youtube`, `twitch`, `social` or `rss`. Sets the emoji, colour and footer text. |
| `enabled` | all | `false` parks the source: its settings stay, but it is skipped and cannot fail the run. Use it for a feed whose service broke and is waiting on a fix. |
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
| Bluesky | `https://bsky.app/profile/<handle>/rss` |
| Anything else | Any RSS/Atom URL you already have: a blog's `/feed`, a podcast, a newsletter. |

X has no official feed, so its URL goes through a free public bridge (FxTwitter). It
works today, but it is a volunteer service: if it starts answering an error, the run
logs will say so and the other sources keep working. If you'd rather not depend on
it, point the `url` at any feed you control.

When a bridge breaks for good, setting `"enabled": false` on that source keeps the
rest of the check green — the run logs `disabled in config.json; skipped` for it
instead of exiting 1 forever, and the alert names it once either way. Nothing is
lost from the config, so the source comes back the moment it is set to `true` again.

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
APIs.

### Twitch live alerts

Twitch has no RSS, so the bot uses the official Twitch API:

1. Go to <https://dev.twitch.tv/console/apps>, register an app (any name, OAuth
   redirect URL `http://localhost`), and copy its **Client ID**.
2. Click **New Secret** and copy the client secret.
3. Add both as repository secrets: `TWITCH_CLIENT_ID` and `TWITCH_CLIENT_SECRET`.

Without them, Twitch sources are skipped with a warning and everything else keeps
working. A secret that Twitch no longer accepts shows up as `HTTP 403` from the token
endpoint: click **New Secret** and replace `TWITCH_CLIENT_SECRET`, then unpark the
source by removing its `"enabled": false`.

#### Rotating the secret without editing the environment

Some hosts' environment editors cannot show a saved value, so changing one secret
there means retyping the whole list. A file wins over the environment instead, exactly
as `DISCORD_TOKEN_FILE` wins over `DISCORD_BOT_TOKEN`: write the new value to
`/root/meret-twitch` (or wherever `TWITCH_CREDENTIALS_FILE` points), and the next check
uses it — no redeploy, no environment edit.

```bash
printf '%s\n' 'the-new-secret' > /root/meret-twitch
chmod 600 /root/meret-twitch
```

The file may hold `TWITCH_CLIENT_ID=…` and `TWITCH_CLIENT_SECRET=…` lines, two bare
lines (client id, then secret), or just the secret on its own — the usual case, since
only the secret changed. Blank lines and `#` comments are ignored, a missing or empty
file falls back to the environment, and `TWITCH_CREDENTIALS_FILE=""` turns the file
off entirely. The file is read on every check, so a rotation needs no restart.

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

### Feed failures and the heartbeat

Two small top-level blocks keep a deployment honest. Both are optional.

```json
"heartbeat": { "channel": "123456789012345678", "hours": 12 },
"alerts": { "channel": "123456789012345678", "after": 3 }
```

- **`heartbeat`** posts one message and then edits that same message every `hours`,
  showing state, presence, uptime, the moderation mode and the last feed check. If it
  stops changing, the bot is down: a phone that Doze froze looks exactly like a quiet
  week otherwise.
- **`alerts`** counts consecutive failures per source in `state.json` and posts once
  when a source has failed `after` checks in a row (with the last error), and once when
  it answers again. A dead X bridge would otherwise be a warning in a log nobody reads.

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

## Moderation

Two independent halves, both off until you turn them on.

### AutoMod rules (Discord enforces them)

Spam, invite links, keyword lists, keyword presets and mention floods, created once and
enforced by Discord itself. No gateway connection, no messages read, and it keeps
working while the machine running Meret is asleep.

```bash
DISCORD_GUILD_ID=123456789012345678 bun run moderate:setup --dry-run   # show the rules
DISCORD_GUILD_ID=123456789012345678 bun run moderate:setup --apply     # create or update them
DISCORD_GUILD_ID=123456789012345678 bun run moderate:setup --check     # exit 1 on drift
```

The rules are named `Meret: …`, so re-running the command updates them in place rather
than adding duplicates. The bot needs **Manage Server** in that guild (re-invite it with
*Manage Server* ticked). Keywords come from `moderation.blockedWords` in `config.json`.

`--check` compares what Discord has with what the script wants and exits non-zero when
a rule is missing, switched off or changed — which is how a rule someone toggled off in
*Server Settings → AutoMod* gets noticed. Schedule it, or run it after any staff change.

### Live filtering (Meret reads each message)

Deletes a flagged message and, optionally, times the member out. Add a `moderation`
block to `config.json` (there is a disabled one there already, ready to fill in):

```json
"moderation": {
  "enabled": true,
  "logChannel": "123456789012345678",
  "action": "timeout",
  "timeoutMinutes": 10,
  "blockInvites": true,
  "blockedWords": ["badword"],
  "regex": ["https?://\\S*\\bscam\\b"],
  "maxMentions": 6,
  "maxCapsPercent": 70,
  "maxEmoji": 12,
  "spam": { "repeatCount": 4, "windowSeconds": 20 },
  "dmOffender": true,
  "escalation": { "steps": [10, 60, 1440] },
  "raid": { "enabled": true },
  "exemptUsers": ["123456789012345678"],
  "exemptRoles": ["123456789012345678"],
  "exemptChannels": ["123456789012345678"]
}
```

| Field | Default | Meaning |
| --- | --- | --- |
| `enabled` | `true` when the block exists | Turn the block back off without deleting it. `MODERATION=0` does the same from the environment. |
| `logChannel` | *(none)* | Channel that gets one embed per action. Leave empty to only log. |
| `action` | `delete` | `delete`, `timeout` (delete plus `timeoutMinutes`, 1–10080) or `shadow` (report what it would remove, change nothing). |
| `blockInvites` | `true` | Delete `discord.gg/…` and `discord.com/invite/…` links. |
| `blockedWords` | `[]` | Case-insensitive substrings. Also used by `moderate:setup`. |
| `regex` | `[]` | Extra patterns, matched case-insensitively. |
| `maxMentions` | `6` | User and role mentions allowed in one message. |
| `maxCapsPercent` / `maxCapsLength` | `70` / `12` | Shouting, once the message has at least that many letters. |
| `maxEmoji` | `12` | Unicode and custom emoji combined. |
| `spam` | `4` per `20s` | The same message that many times in that window. |
| `dmOffender` | `false` | DM the member the reason, so a removal is not just silence. |
| `escalation` | *(off)* | `{ "steps": [10, 60, 1440] }`: timeout minutes for the 1st, 2nd and 3rd offence within `resetHours` (default 24). Turning it on applies timeouts even with `action: "delete"`. |
| `raid` | *(off)* | `{ "enabled": true }` reports a burst of recently joined members posting at once. It never deletes: `members` (5), `windowSeconds` (60) and `tenureHours` (24) describe the burst. |
| `exemptUsers` | `[]` | Member ids never touched. |
| `exemptRoles` | `[]` | Manual override: role ids whose members are never touched. Roles carrying **Administrator** or **Manage Guild** are skipped automatically (see below), so this is only needed for other trusted roles, such as a trial-mod role with no permissions. |
| `exemptChannels` | `[]` | Channel ids never read (bot-log channels, staff rooms). |

Live filtering needs three things the alerts never did:

1. **The Message Content intent**: Developer Portal → your app → *Bot* → *Privileged
   Gateway Intents* → enable it. Without it Discord closes the connection with 4014 and
   says so in the log (and `/health` shows the same error).
2. **Permissions**: *Manage Messages* to delete, *Moderate Members* to time out, and
   *Send Messages* where it posts the log.
3. **A running process**: it only reads messages while Meret's gateway is up, so a
   phone that Doze puts to sleep moderates nothing. The AutoMod rules above cover that.

Bots are never touched, so Meret's own alerts and other bots' messages pass through.
Neither is staff: anyone whose roles carry *Administrator* or *Manage Guild*, plus the
guild owner, is skipped automatically. Meret reads the guild's role list when it starts
moderating and re-reads it every 10 minutes, so a new admin role needs no config change.
`exemptRoles` stays as the manual override for roles without those permissions.

While a guild's role list has never been read — the first message after a restart, or a
request that failed — nothing is moderated there, so an admin cannot be caught by
mistake; the log warns when that happens.

#### Try it in shadow mode first

Set `"action": "shadow"` and the bot does everything except act: the message stays up,
nobody is timed out, and the log channel gets an amber embed saying what it would have
removed and why. Run it for a week on real chatter, tune `maxEmoji` and friends until
the reports are all things you agree with, then switch to `delete`. Shadow mode also
never DMs anyone.

#### Edited messages

An edit is judged exactly like a new message, so a harmless message edited into an
invite or a slur does not slip past. Edits are marked "edited message" in the log and
are not counted by the repeat tracker.

#### Telling the member why, and escalating

With `dmOffender` the member gets a short DM naming the rule and, if there is one, the
timeout. Closed DMs are logged and otherwise ignored. `escalation` replaces the fixed
timeout with a ladder: the first offence in `resetHours` gets `steps[0]` minutes, the
second `steps[1]`, and so on, capped at a week. Strike counts are in memory, so a
restart forgives.

#### Raid watch

When `raid.enabled` is on, Meret also watches for a burst of messages from members who
joined within `tenureHours` of posting. Five such members in a minute produces one
amber "possible raid" embed in `logChannel` listing them, with a cooldown so a long
burst reports once. It deletes nothing — a friendly influx looks the same from here.

### `/meret` commands

Staff with *Administrator* or *Manage Server* can retune the bot from Discord instead of
editing `config.json` on a phone:

| Command | What it does |
| --- | --- |
| `/meret status` | Connection state, presence, moderation mode, current limits, how many staff roles are known, and the last feed check. |
| `/meret exempt-role action:add role:@Role` | Never action members with that role (also `action:remove`). |
| `/meret threshold setting:mentions value:8` | Change the mention, emoji or repeat limit. |

Replies are ephemeral. Changes apply immediately and are saved to
`runtime-overrides.json` beside the state file, so they survive a restart and a
redeploy; `config.json` stays the source of truth for everything else. The command is
registered when the gateway starts, and Discord can take up to an hour to show a global
command the first time.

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
- `src/gateway.js` — holds the gateway connection, applies moderation, heartbeats.
- `src/moderation.js` — the rule checks, with no Discord calls in them.
- `src/staff.js` — who runs the guild, read from its roles.
- `src/raid.js`, `src/strikes.js`, `src/heartbeat.js`, `src/commands.js` — raid bursts,
  repeat-offence ladder, the alive message and `/meret`.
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
- The X row uses a free third-party bridge (FxTwitter). It can go down or start
  rate-limiting without notice; a failed source only logs a warning and the rest keep
  running (and now alerts you after a few in a row).
- Shadow mode, escalation strikes and `/meret` overrides live in memory and in
  `runtime-overrides.json`; a fresh host without that file starts from `config.json`.

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| `HTTP 401` from Discord | The bot token was reset (or the webhook deleted) — copy the current value into the secret. |
| `HTTP 403` from Discord | The bot can't post in that channel: check it was invited and has *View Channels*, *Send Messages* and *Embed Links*. |
| `HTTP 404` from a feed URL | The handle or URL in `config.json` is wrong. |
| Workflow fails at the commit step | *Settings → Actions → General → Workflow permissions* must allow read **and write**. |
| Nothing posted after the first run | The first run only records existing items; you get alerts from the next new post on. |
| Twitch warning about credentials | Add `TWITCH_CLIENT_ID` and `TWITCH_CLIENT_SECRET`, or remove the Twitch source. |
| `/meret` does not appear | Global commands can take an hour; check the log for `[commands] /meret registered`. |
| A staff member was actioned | Their role must carry *Administrator* or *Manage Guild*, or add it with `/meret exempt-role`. |
