# Self-hosting: running it all day on your own server

How to run Meret on a machine you own instead of GitHub Actions. Everything
else about the bot is in [the README](../README.md).

GitHub Actions is only a clock and a place to keep `state.json`. To watch your feeds
from your own box all day, run the same one-shot program on a schedule there — no
port is opened and no long-lived Discord connection is needed. Pick one:

**Docker (when the box already runs containers)**

```bash
cp .env.example .env        # fill in the tokens
docker compose up -d --build
docker compose logs -f      # watch it work; Ctrl-C is safe, the bot keeps running
```

The container loops every `INTERVAL` seconds (default 300) and keeps `state.json`
in the `meret-state` volume, so restarts and rebuilds don't replay old posts. To
carry over the state from the GitHub-run copy:

```bash
docker compose run --rm --entrypoint sh meret -c 'cat > /data/state.json' < state.json
```

**systemd timer (bare-metal Linux)**

Copy `deploy/meret.service` and `deploy/meret.timer` into `/etc/systemd/system/`,
set the user and `WorkingDirectory` in the service to match where you put the
folder, then:

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now meret.timer
systemctl list-timers meret.timer     # shows the next check
journalctl -u meret.service -f        # shows each check's log
```

The timer fires every two minutes, systemd won't start a second copy while one is
still running, and `flock` stops a manual run from overlapping it.

**Plain loop or cron**

```bash
INTERVAL=120 ./bin/watch.sh      # loops forever; also honours STATE= and NODE_BIN=bun
```

```cron
*/3 * * * * cd /opt/Meret-Bot && flock -n /tmp/meret.lock node src/index.js >> meret.log 2>&1
```

Whatever you choose:

- Keep `state.json` on storage that survives restarts. If it is lost, the next run
treats every source as new and records them silently (nothing is posted), but it
forgets the live card it was editing, so a stream in progress gets a second card.
- Never let two runs overlap: both read the state file and can both post the same item.
- The 5-minute default is gentle on the free X and Instagram bridges; 120 seconds
  works fine if you want alerts sooner.
- Now that the tokens live on your server, rotate the bot token and the Twitch
  client secret, and keep `.env` out of git (it already is).
