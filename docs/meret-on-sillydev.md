# How Meret runs for the Troupe

Meret is the Discord bot of The Grewdon Troupe. She does not run on GitHub Actions:
she lives on a Sillydev Node container, which keeps one process alive all day.

`MAIN_FILE` in `sillydev.conf` is `start.js`. On every start the Sillydev egg runs
`npm install`, then `node start.js`. `start.js` points the key files at files beside
the code, sets the presence to `Watching the Troupe`, and only then imports
`src/gateway.js`. The import is dynamic on purpose: a static one would run the gateway
before those settings exist.

The gateway holds the Discord socket, applies moderation, beats the heartbeat, and
runs a feed check every `INTERVAL` seconds.

## The key files

| File | Holds | Set by |
| --- | --- | --- |
| `meret-token` | the bot token | `DISCORD_TOKEN_FILE` in `start.js` |
| `meret-twitch` | the Twitch client id and secret | `TWITCH_CREDENTIALS_FILE` in `start.js` |
| `meret-sfw` | the SFW API key for the image check | `SFWAPI_KEY_FILE` in `start.js` |

A file wins over the environment. That is why a secret can change with no redeploy:
write the new value to the file, and the next check reads it.

All three are in `.gitignore`. The repository is public, so a key in a commit is a key
given away. If one ever lands in a commit, replace it at the source.

## Deploying a change

1. Push to `main`.
2. The panel deploys the repository. Two deploys can catch the repo between two
   commits, so land a change in one commit or change importers before the file they
   import.
3. Restart from the panel.
4. Run `node scripts/deploy-check.js` with `SILLYDEV_KEY` set, or
   `node scripts/deploy-check.js --key-file ../.sillydev-key`.

The deploy check restarts the server, then reads the panel log. It passes when the log
shows `connected as Meret`. It fails on `Error [` or `MODULE_NOT_FOUND`, and it prints
the last log lines so the cause is visible. A failed check means the old code is still
down: fix it, push again, run the check again.

## Checks before a push

`npm run check` runs `scripts/check.js`. It reads every file in `src/` and checks four
things:

- the file parses (`node --check`);
- the module loads, so a missing package shows up here;
- every import points at a file that exists;
- `config.json` loads and `state.json` parses.

`.github/workflows/check.yml` runs the same script on every push, so a broken commit
turns red in Actions even if the deploy already happened.

The rule behind the script: **change the importers first, delete the file last.** On
2026-12-10 a two-step removal of the Archipelago rooms deleted `src/archipelago.js` in
one commit and changed `src/config.js` in the next. The panel deployed the state in
between, and two deploys crashed with `MODULE_NOT_FOUND` until the file was written by
hand. A single commit, or the importers first, would have avoided it.

## Knowing she is alive

The heartbeat posts one message in `heartbeat.channel` and edits it every
`heartbeat.hours`. The footer says `posted once, edited since`. A message that stops
changing is the first sign that the process died.

`/health` answers on `PORT` when the host sets one. It reports the state, the last
error, and whether the image check is on.

`scripts/watchdog.js` watches the heartbeat from outside. It reads the message and
alerts in `alerts.channel` when the last edit is older than `heartbeat.hours` plus 30
minutes. It alerts at most once an hour, so a long outage does not flood the channel.
`.github/workflows/watchdog.yml` runs it every 10 minutes.

One limit: GitHub pauses a scheduled workflow after 60 days without repository
activity. If nothing in the repo changes for two months, the watchdog stops too.

## When she is down

1. Read the panel log. The first error line names the cause; the lines after it are
   usually the same error again.
2. Look for `MODULE_NOT_FOUND`. It means the host has code from between two commits.
   Push the missing file, or write the current one to the host.
3. Restart from the panel.
4. Run `node scripts/deploy-check.js` and wait for the pass line.

If the log has no error and the bot is silent, check the heartbeat message and the
last watchdog run in Actions before you touch the code.
