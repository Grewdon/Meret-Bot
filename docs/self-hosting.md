# Self-hosting: keeping Meret online and checking feeds all day

How to run Meret on a machine you own instead of GitHub Actions. Everything else
about the bot is in [the README](../README.md).

There are two ways to run it there:

- **Gateway mode** — `node src/gateway.js` (or `bun src/gateway.js`). The bot holds
  a Discord gateway connection, so it shows up in your member list as an
  online/idle member and stays there, and it runs the feed checks in the same
  process. This is what the Docker image starts.
- **Poll-only mode** — `node src/index.js` on a timer. Posts the same alerts but
  keeps no connection, so the bot appears offline in the server.

Gateway mode needs Node 22+ (the first version with a built-in WebSocket) or Bun.
Poll-only mode still runs on Node 20, including on GitHub Actions.

## Presence

The gateway process sets a presence when it connects and re-sends it after every
reconnect, so the status survives network blips:

| Variable | Default | Meaning |
| --- | --- | --- |
| `PRESENCE_STATUS` | `idle` | `online`, `idle`, `dnd` or `invisible`. `idle` marks the bot as away while it stays connected. |
| `PRESENCE_ACTIVITY` | *(none)* | Text shown under the bot's name, for example `the troupe`. |
| `PRESENCE_ACTIVITY_TYPE` | `0` | `0` playing, `1` streaming, `2` listening, `3` watching, `4` custom status (the text as written, no verb), `5` competing. |

An unrecognised status falls back to `idle`. Presence needs no privileged intents: with
live moderation off the bot identifies with `intents: 0`, because it never reads
message content. Turning moderation on adds the message intents instead.
A bot's status only shows to other people in shared servers, and Discord renders
the bot's own status to itself as online regardless.

## Docker

```bash
cp .env.example .env        # DISCORD_BOT_TOKEN, DISCORD_CHANNEL_ID, Twitch keys
docker compose up -d --build
docker compose logs -f      # presence + each feed check; Ctrl-C is safe
```

The container runs gateway mode: it stays connected and checks feeds every
`INTERVAL` seconds (default 300), keeping `state.json` in the `meret-state` volume
so restarts and rebuilds don't replay old posts. Set `PRESENCE_STATUS` or
`PRESENCE_ACTIVITY` in `docker-compose.yml` (or `.env`) to change the status.

To carry over the state from a GitHub-run copy:

```bash
docker compose run --rm --entrypoint sh meret -c 'cat > /data/state.json' < state.json
```

To run one poll and exit instead — for example from an external scheduler:

```bash
docker compose run --rm meret node src/index.js
```

## Sillydev

Sillydev is a panel host, not a Docker host: it starts the code with one command from the
Node.js or Bun runtime you give it, so the `Dockerfile` is not used there. A free server has
256 MB of RAM, 25% of one core and 1 GB of disk. It needs no card, has no renewal button and
does not sleep when idle. The tier is paid for by adverts on its site.

1. **New server → Node.js.** On the Startup tab pick the **Node.js 22** image. Gateway mode
   needs Node 22 or newer for its built-in WebSocket, and the other choice listed there is
   Node.js 20.
2. **Main file:** `start.js`. The panel starts `node /home/container/start.js`, which points
   the token-file settings at files beside the code and then starts gateway mode. Do not
   leave it at `index.js`: that is poll-only, and the bot would show as offline.
3. **Source:** link `Grewdon/Meret-Bot` on `main` from the server's GitHub tab, or upload the
   folder with the file manager or SFTP. Do not upload `node_modules`; there are no
   dependencies to install.
4. **Token:** the free Node.js egg offers only `MAIN_FILE` and the package options as startup
   variables, so the token goes in a file beside the code. In the file manager make
   `/home/container/meret-token` and put the token in it on its own, one line, with no
   `DISCORD_BOT_TOKEN=` in front: `start.js` points the bot at that file. `/root/meret-token`,
   the path used on the phone, is outside the server's folder and is not read here. Twitch
   keys go the same way in `/home/container/meret-twitch`, as `TWITCH_CLIENT_ID=…` and
   `TWITCH_CLIENT_SECRET=…` lines. Both files are in `.gitignore`, so they cannot be
   committed. If the panel does give you a field for your own variables, set
   `DISCORD_TOKEN_FILE` there and start `src/gateway.js` instead. `DISCORD_CHANNEL_ID` is not
   needed: `config.json` names the channels. An uploaded `.env` only works with the Bun
   runtime, which reads it by itself; Node does not.
5. **Start** the server and read the console. You should see the presence line and then a feed
   check. The first check on an empty state records what is already there and posts nothing.

No port and no domain are needed: the bot only makes outbound connections. The panel gives
the server an address and port anyway, and they do no harm. If the panel sets `PORT` the bot
would also answer `/health` on it.

The 1 GB of disk is persistent, so `meret-state.json` survives a restart. Keep the state in its
own file, not the `state.json` in the repository: a GitHub deploy pulls the branch and would
otherwise bring the old GitHub Actions state back.

Switch the GitHub Actions schedule off first (repo → *Actions* → *Social alerts* →
*Disable workflow*). The bot keeps its own state, so if both run they each announce the same
new post.

The panel is run by one small team, and its staff can reach the files and settings of your
server, so they can read the bot token if they choose to. Rotate the token if you stop
trusting the host.

## Homedroid (Android phone)

Homedroid deploys from git and hands the app a `$PORT`, which gateway mode is happy
with: no Docker and no systemd needed. In Deployments → New deployment → *From Git*:

| Field | Value |
| --- | --- |
| Repository URL | `https://github.com/Grewdon/Meret-Bot` |
| Branch | `main` |
| Runtime | **Bun** (or Node, if that runtime is 22+) |
| Build command | *(leave empty — there are no dependencies)* |
| Start command | `bun src/gateway.js` |
| Port | a free port that Homedroid does not reserve, for example `8710` — `3000` is AdGuard Home's admin port, and `8080`, `8090`, `8096` and `8801` are Homedroid's |

Homedroid fixes the port when the deployment is created and its settings form cannot
change it afterwards, so a deployment that picked a port another app already owns has to
be deleted and made again with a new one. Only the port is lost with it: the two token
files below and a `STATE` path outside the deploy folder carry over untouched.

Set these as the deployment's environment variables: `DISCORD_BOT_TOKEN`,
`DISCORD_CHANNEL_ID`, `TWITCH_CLIENT_ID`, `TWITCH_CLIENT_SECRET`, `INTERVAL=300`, and
`STATE` pointing at persistent per-app storage outside the deploy folder — a redeploy
builds into a fresh directory, so a `state.json` left there is lost.

The Homedroid environment editor lists the saved key names but never their values, and
saving with *Replace the variables* rewritten writes the whole list back — so changing
one secret there means retyping everything. Both secrets have a file fallback that
wins over the environment and needs no redeploy:

| File | Holds | Default path |
| --- | --- | --- |
| `DISCORD_TOKEN_FILE` | the bot token on its own | `/root/meret-token` |
| `TWITCH_CREDENTIALS_FILE` | the client secret on its own, or `KEY=value` lines for both | `/root/meret-twitch` |

Rotating the Twitch secret therefore becomes `printf '%s\n' 'new-secret' >
/root/meret-twitch`, and the next check picks it up. Set either variable to an empty
string to turn its file off, and keep both files `chmod 600`.

With `PORT` set the bot answers `GET /health` with JSON: `ok`, `state` (`starting`,
`connecting`, `connected` or `error`), `lastError`, `connected`, `presence`,
`checkRunning`, `lastCheck`, `moderation` (the action it takes on a flagged message, `null`
while live filtering is off), `uptimeSeconds`. It starts listening
before it contacts Discord, and a missing or rejected token no longer ends the
process: it stays up, retries about once a minute, and `/health` carries the reason,
so a misconfigured deployment reports the error instead of showing as an unexplained
restart loop. That is the only thing it ever listens for; alerts go out over outbound
connections only.

Two phone notes: disable battery optimisation for Homedroid, or Android's Doze freezes
the app and drops the gateway connection; and switch the GitHub Actions schedule off
before the phone takes over, because the two keep separate state files and would each
announce the same new post.

If you use live moderation, remember that it only runs while this process is up: when
Doze freezes the app, nothing is read or deleted. The AutoMod rules from
`bun run moderate:setup` are enforced by Discord, so they keep working through it.

## systemd, bare metal

Gateway mode, as a normal service that restarts itself:

```ini
[Unit]
Description=Meret (gateway)
After=network-online.target
Wants=network-online.target

[Service]
User=meret
WorkingDirectory=/opt/Meret-Bot
EnvironmentFile=/opt/Meret-Bot/.env
ExecStart=/usr/bin/node src/gateway.js
Restart=always
RestartSec=10

[Install]
WantedBy=multi-user.target
```

`systemctl enable --now meret` starts it and `journalctl -u meret -f` shows the
presence and every check.

Poll-only on a timer is in `deploy/meret.service` and `deploy/meret.timer`: copy
both into `/etc/systemd/system/`, set the user and `WorkingDirectory`, then
`systemctl enable --now meret.timer`. It fires every two minutes, systemd won't
start a second copy while one is running, and `flock` stops a manual run from
overlapping it.

## Plain loop or cron (poll-only)

```bash
INTERVAL=120 bash bin/watch.sh   # loops forever; also honours STATE= and NODE_BIN=bun
```

```cron
*/3 * * * * cd /opt/Meret-Bot && flock -n /tmp/meret.lock node src/index.js >> meret.log 2>&1
```

## Whatever you choose

- Keep `state.json` on storage that survives restarts. If it is lost, the next run
  treats every source as new and records them silently (nothing is posted), but it
  forgets the live card it was editing, so a stream in progress gets a second card.
- Never let two runs overlap: both read the state file and can both post the same
  item. Gateway mode runs its own checks one at a time, so don't also point a cron
  or a second container at the same state file.
- The 5-minute default is gentle on the free X bridge; 120 seconds
  works fine if you want alerts sooner.
- Now that the tokens live on your server, rotate the bot token and the Twitch
  client secret, and keep `.env` out of git (it already is).
- `DISCORD_GATEWAY_URL` overrides the gateway address. It exists so the gateway
  client can be pointed at a local stub while testing; leave it unset in normal use.
