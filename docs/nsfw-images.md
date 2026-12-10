# NSFW images

Meret's text rules never looked at pictures, so a nude photo passed the blocklist and
the mention limits. The `moderation.nsfw` block closes that gap. Every image in a
message is read by a small model that runs **on this machine**: [nsfwjs][nsfwjs] on
MobileNetV2. Nothing is uploaded, there is no account, no key and no monthly credit.

[nsfwjs]: https://github.com/infinitered/nsfwjs

The model returns five classes. They map to the same levels the config uses:

| Class | Level | Meaning |
| --- | --- | --- |
| Neutral | 0 | Everyday pictures: people, places, objects |
| Drawing | 0 | Drawn or painted pictures with no nudity |
| Sexy | 1 | Swimwear, lingerie, cleavage |
| Hentai | 2 | Drawn nudity |
| Porn | 3 | Explicit photos |

```json
"nsfw": {
  "enabled": true,
  "blockLevel": 2,
  "maxPerMessage": 3,
  "maxPerHour": 120
}
```

| Field | Default | Meaning |
| --- | --- | --- |
| `enabled` | `false` | Turns the check on. Off leaves every message to the text rules. |
| `blockLevel` | `2` | Remove from this level up. `1` also removes revealing pictures, `3` only explicit ones. |
| `maxPerMessage` | `3` | Images read per message. |
| `maxPerHour` | `120` | Cap on the work per hour, so a member posting walls of pictures cannot keep the host busy. |

A class counts when the model is at least 30% sure of it, and the highest class that
counts decides. So a picture the model calls 45% Porn and 50% Sexy is removed at level
2, which looking only at the top class would miss.

## Setup

The model needs four packages, and `npm install` adds them: `nsfwjs`,
`@tensorflow/tfjs`, `@tensorflow/tfjs-backend-wasm` and `sharp` (which reads the
picture). There is nothing to sign up for.

On a host that starts the bot itself, `npm install` runs before the bot, so a deploy is
enough. On Sillydev the egg does that on every start.

- **Speed.** The model runs in WebAssembly. On a small server one picture takes about a
  second. Without WebAssembly it falls back to plain JavaScript, which takes several
  seconds, and the log says so.
- **Memory.** About 250 MB while she runs, because the model and the runtime stay in
  memory after the first picture.
- **Disk.** About 380 MB in `node_modules`. `sharp` and TensorFlow.js are the bulk.

Without the packages the log says `[nsfw] image checks are off: the local model did not
start`, and every other feature keeps working.

## What happens to a flagged image

It is handled like any other broken rule: the message is deleted, the strike ladder
applies, `dmOffender` sends the member the reason, and `logChannel` gets an embed with
the class and how sure the model was. An image-only message shows as
`(1 attachment, no text)` in the log, because there is no text to quote.

An image that is gone, larger than 12 MB or unreadable removes nothing. It only writes
a warning, so a broken download never deletes a member's picture by accident.

Staff, exempt roles and exempt channels are skipped, and other bots are never checked.
`/health` shows `nsfw: "on"` when the check is running.

## Limits

The model is not a moderator. It was trained on common pictures and it can be wrong in
both directions: a swimsuit photo from behind can score as Porn, and a drawing with
unusual style can pass as Neutral. At level 2 the misses are rare, but a member who was
removed by mistake should be told so — and added to `exemptRoles` if they post such
pictures on purpose.
