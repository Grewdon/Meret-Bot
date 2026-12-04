# Social alerts bot

A small Discord bot that announces your new videos, livestreams and social posts.
It runs on GitHub Actions — no server, no database, no dependencies — and posts to
a Discord webhook.

Every 10 minutes a scheduled workflow checks the sources in `config.json`, compares
them with what it has already announced in `state.json`, and posts anything new to
Discord as a rich embed with thumbnail, title, link and timestamp.

GitHub can't keep a long-running bot process alive, so instead of holding a Discord
gateway connection the bot polls feeds on a schedule and pushes messages over the
Discord REST API. In practice the alert arrives within a few minutes of you posting,
and you never pay for hosting.

## Setup

1. **Create a Discord webhook.** In Discord: *Server Settings → Integrations →
   Webhooks → New Webhook*, pick the channel, then **Copy Webhook URL**.
   The webhook needs *Send Messages* and *Embed Links* in that channel.

2. **Fill in `config.json`** with your own sources (see below) and delete the rows
   you don't use.

3. **Push this folder to a GitHub repository.** A public repo is recommended: Actions
   minutes are unlimited there, and a 10-minute schedule would use up the free
   private-repo quota quickly.

4. **Add the webhook as a secret.** Repo → *Settings → Secrets and variables → Actions
   → New repository secret*: name `DISCORD_WEBHOOK_URL`, value the URL from step 1.

5. **Run it once.** *Actions* tab → enable workflows → *Social alerts* →
   *Run workflow*. The first run for each source only records what already exists,
   so it won't dump your whole backlog into the channel. Use the **test** input (or
   `--test` locally) to check that the webhook works.

After that it runs on its own. To preview what would be posted without sending
anything, run the workflow with the **dry_run** input checked and read the log.

## config.json

```json
{
  "brand": "Your Name",
  "maxPerRun": 5,
  "sources": [
    { "id": "youtube", "kind": "youtube", "name": "YouTube", "handle": "@yourchannel" },
    { "id": "twitch", "kind": "twitch", "name": "Twitch", "handle": "yourtwitchlogin" },
    { "id": "bluesky", "kind": "social", "name": "Bluesky", "url": "https://bsky.app/profile/you.bsky.social/rss" },
    { "id": "mastodon", "kind": "social", "name": "Mastodon", "url": "https://mastodon.social/@you.rss" }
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
| `mention` | all | Optional ping added above the embed: `@everyone`, `<@USER_ID>` or `<@&ROLE_ID>`. |
| `color` | all | Optional embed colour as a number, e.g. `10181046`. |
| `maxPerRun` | all | Optional cap on items announced per check (max 10). |
| `announceOnFirstRun` | all | `true` posts the newest existing item the first time a source is added. Off by default so the bot doesn't spam old posts. |

Top-level `brand` is appended to each embed's footer; top-level `maxPerRun` is the
default per-source cap.

### Where to get feed URLs

| Platform | What to use |
| --- | --- |
| YouTube | `"kind": "youtube", "handle": "@yourchannel"`. No API key needed. |
| Twitch (live alerts) | `"kind": "twitch", "handle": "yourlogin"` plus the Twitch credentials below. |
| Bluesky | `https://bsky.app/profile/<handle>/rss` |
| Mastodon | `https://<instance>/@<user>.rss` |
| Reddit | `https://www.reddit.com/user/<user>/.rss` |
| Medium | `https://medium.com/feed/@<user>` |
| Tumblr | `https://<blog>.tumblr.com/rss` |
| Substack / blog / podcast | The site's `/feed`, `/rss` or `/atom.xml` URL |
| Instagram, TikTok, X | No official RSS. Use a feed from a service such as RSSHub, or a tool that publishes one. |

Any RSS or Atom URL works with `"kind": "social"` or `"kind": "rss"`.

### Twitch live alerts

Twitch has no RSS, so the bot uses the official Twitch API:

1. Go to <https://dev.twitch.tv/console/apps>, register an app (any name, OAuth
   redirect URL `http://localhost`), and copy its **Client ID**.
2. Click **New Secret** and copy the client secret.
3. Add both as repository secrets: `TWITCH_CLIENT_ID` and `TWITCH_CLIENT_SECRET`.

Without them, Twitch sources are skipped with a warning and everything else keeps
working.

### Using a bot token instead of a webhook

If you already have a Discord application, the bot can post as itself instead:

1. Create a bot at <https://discord.com/developers/applications>, invite it to your
   server with *Send Messages* and *Embed Links* permissions.
2. Add secrets `DISCORD_BOT_TOKEN` and `DISCORD_CHANNEL_ID` (enable *Developer Mode*,
   then right-click the channel → *Copy Channel ID*).

If `DISCORD_WEBHOOK_URL` is set it wins; otherwise the token pair is used.

## Running it locally

Node 20+ or Bun is enough — there is nothing to install.

```bash
cp .env.example .env      # then put your webhook URL in it
bun src/index.js --test          # send a test alert
bun src/index.js --dry-run       # show what would be posted, change nothing
bun src/index.js                 # real run; writes state.json
bun src/index.js --source youtube  # only one source
```

With Node, use `node src/index.js` instead and pass `--env-file=.env`.
`bun` also reads `.env` automatically.

## How it works

- `src/index.js` — CLI: loads config and state, checks each source, posts new items.
- `src/feed.js` — fetches and parses RSS/Atom, and resolves YouTube handles to
  channel ids (cached in `state.json`).
- `src/xml.js` — a tiny XML reader for feeds, so there are no npm dependencies.
- `src/twitch.js` — Twitch Helix live-status checks.
- `src/discord.js` — builds the embeds and posts them (with rate-limit retries).
- `state.json` — ids already announced, committed back by the workflow.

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

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| `HTTP 401` / `HTTP 404` from Discord | The webhook was deleted or rotated — create a new one and update the secret. |
| `HTTP 404` from a feed URL | The handle or URL in `config.json` is wrong. |
| Workflow fails at the commit step | *Settings → Actions → General → Workflow permissions* must allow read **and write**. |
| Nothing posted after the first run | The first run only records existing items; you get alerts from the next new post on. |
| Twitch warning about credentials | Add `TWITCH_CLIENT_ID` and `TWITCH_CLIENT_SECRET`, or remove the Twitch source. |
