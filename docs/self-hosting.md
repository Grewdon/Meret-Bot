| Variable | Default | What it does |
| --- | --- | --- |
| `DISCORD_BOT_TOKEN` | *(none)* | The bot token. `DISCORD_TOKEN_FILE` wins over it when both are set. |
| `DISCORD_TOKEN_FILE` | `/root/meret-token` | A file holding the token. Outside the project, so a redeploy keeps it. |
| `CONFIG` | `config.json` | Where to read the feeds and the moderation settings. |
| `STATE` | `state.json` | What was already announced, so nothing is posted twice. |
| `INTERVAL` | `300` | Seconds between feed checks in gateway mode. Never less than 60. |
| `MODERATION` | *(on)* | `0` leaves the message intents off, so the bot only reads feeds. |
| `PORT` | *(none)* | When set, answers `/health` there, for hosts that restart an app that listens to nothing. |
| `PRESENCE_STATUS` | `idle` | `online`, `idle`, `dnd` or `invisible`. |
| `PRESENCE_ACTIVITY` | *(none)* | Text shown under the bot's name, for example `the troupe`. |
| `PRESENCE_ACTIVITY_TYPE` | `0` | `0` playing, `1` streaming, `2` listening, `3` watching, `4` custom status (the text as written, no verb), `5` competing. |
| `NO_MENTION` | *(unset)* | `1` posts alerts without pinging any role. |
| `TRUNCATE` | *(unset)* | Maximum characters of a feed title or post. |
| `TWITCH_CLIENT_ID`, `TWITCH_CLIENT_SECRET` | *(none)* | Needed for the stream status check. Read from `TWITCH_CREDENTIALS_FILE` when that is set. |
| `TWITCH_CREDENTIALS_FILE` | `/root/meret-twitch` | A file holding the two Twitch values, one per line. |

## The status line

Set `PRESENCE_STATUS` to `online`, `idle`, `dnd` or `invisible`, and `PRESENCE_ACTIVITY`
to the text. Type `4` shows the text as a custom status, with no word of Discord's in
front of it; types `0` to `3` and `5` add their own verb ("Playing", "Watching" and so on).
On Docker, change `PRESENCE_ACTIVITY` in `docker-compose.yml` (or `.env`) to change the status.
