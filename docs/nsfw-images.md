# NSFW images

Meret's text rules never looked at pictures, so a nude photo passed the blocklist and
the mention limits. The `moderation.nsfw` block closes that gap: each image in a
message goes to the [SFW API](https://sfwapi.dev) through its official SDK
([sfwbot/sfwapi-js](https://github.com/sfwbot/sfwapi-js)), which answers with a level.

| Level | Name | Example |
| --- | --- | --- |
| 0 | Everyday | Clothed people, landscapes, objects |
| 1 | Revealing | Swimwear, lingerie, cleavage |
| 2 | Implied nudity | Covered nudity, suggestive poses |
| 3 | Explicit | Exposed genitalia, sexual acts |

```json
"nsfw": {
  "enabled": true,
  "blockLevel": 2,
  "blockObjects": false,
  "art": "same_as_photos",
  "maxPerMessage": 3,
  "maxPerHour": 60
}
```

| Field | Default | Meaning |
| --- | --- | --- |
| `enabled` | `false` | Turns the check on. Off leaves every message to the text rules. |
| `blockLevel` | `2` | Remove from this level up. |
| `blockObjects` | `false` | Also remove adult toys and objects. |
| `art` | `same_as_photos` | How drawn pictures are judged: `allow`, `block_from_1`, `block_from_2`, `block_from_3` or `same_as_photos`. |
| `maxPerMessage` | `3` | Images checked per message. |
| `maxPerHour` | `60` | Cap on credit use, so a member posting walls of pictures cannot empty the account. |

## The two setup steps

1. **Install the package.** The SDK is the bot's only dependency:

   ```bash
   npm install
   ```

   Without it the log says `[nsfw] image checks are off: @sfwapi/sdk is not
   installed` and every other feature keeps working.

2. **Add a key.** Make an account at <https://sfwapi.dev/console> (500 credits a
   month, no card) and copy the key. Either set `SFWAPI_API_KEY`, or write the key to
   a file, which is how a panel host with no variable field can have one:

   ```bash
   printf '%s\n' 'your-key' > /root/meret-sfw
   chmod 600 /root/meret-sfw
   ```

   The file wins over the variable. `SFWAPI_KEY_FILE` points somewhere else, and an
   empty value turns the file off. `start.js` already points it at `meret-sfw` beside
   the code on Sillydev.

## What happens to a flagged image

It is handled like any other broken rule: the message is deleted, the strike ladder
applies, `dmOffender` sends the member the level, and `logChannel` gets an embed with
the level and the credits left. An image-only message shows as `(1 attachment, no
text)` in the log, because there is no text to quote.

An API error removes nothing. A wrong key, an outage or an image that is already gone
only writes a warning, so a broken API never deletes a member's picture by accident.

Staff, exempt roles and exempt channels are skipped, and other bots are never checked.

## Credits

One image is one credit, and a GIF counts as one credit per sampled frame. 500 free
credits a month is roughly 16 a day; `maxPerHour` keeps a busy hour from spending the
whole month at once. `/health` shows `nsfw: "on"` when the check is running.
