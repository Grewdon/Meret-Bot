/**
 * NSFW image checks with a model that runs on this machine.
 *
 * nsfwjs (MobileNetV2, weights shipped inside the package) looks at each picture and
 * names it Neutral, Drawing, Sexy, Hentai or Porn. Nothing leaves the host: there is no
 * key, no account and no monthly limit. The cost is about a second of CPU and about
 * 250 MB of memory while she runs.
 *
 * The model runs in WebAssembly, so no compiler and no native build are needed on the
 * host. When the packages are missing, image checking only turns itself off with one
 * line in the log, and the alerts keep running.
 */
import path from "node:path";
import { createRequire } from "node:module";

const IMAGE_TYPE = /^image\//i;
const IMAGE_NAME = /\.(png|apng|jpe?g|gif|webp|avif|bmp)$/i;
/** A larger picture is not downloaded: it would cost memory for no extra accuracy. */
const MAX_BYTES = 12 * 1024 * 1024;
const MAX_PIXELS = 50_000_000;
const FETCH_TIMEOUT_MS = 15_000;
/** The size the model expects. */
const SIDE = 224;
/** A class must be at least this sure before its level counts. */
const CONFIDENCE = 0.3;

const LEVEL_OF = { Neutral: 0, Drawing: 0, Sexy: 1, Hentai: 2, Porn: 3 };
const WORD_OF = { Sexy: "revealing content", Hentai: "drawn nudity", Porn: "explicit content" };

/**
 * The gateway asks for a key before it starts this checker. The model needs none, so the
 * answer is empty and createNsfwWatch ignores it: one line fewer at the call site, and
 * no secret to look after.
 */
export function resolveApiKey() {
  return "";
}

/**
 * The image URLs on one message, up to `limit`. GIFs are still images to Discord, so
 * they are checked as one picture. Videos are left alone: they are not what this is for.
 */
export function imageUrls(message, limit) {
  const urls = [];
  for (const attachment of message?.attachments ?? []) {
    const url = typeof attachment?.url === "string" ? attachment.url : "";
    if (!/^https?:\/\//i.test(url)) continue;
    const type = String(attachment?.content_type ?? "");
    const name = String(attachment?.filename ?? "");
    // Discord leaves content_type out now and then, so the file name is the fallback.
    if (type ? !IMAGE_TYPE.test(type) : !IMAGE_NAME.test(name)) continue;
    urls.push(url);
    if (urls.length >= limit) break;
  }
  return urls;
}

/**
 * The verdict for one set of model scores, or null. A class counts when it is at least
 * `CONFIDENCE` sure, and the highest level that counts decides: a 45% "Porn" under a
 * 50% "Sexy" is still explicit, which taking only the top class would miss.
 */
export function verdictFor(predictions, blockLevel) {
  let level = 0;
  let best = null;
  for (const entry of predictions ?? []) {
    const at = LEVEL_OF[entry?.className];
    if (at === undefined || !(entry.probability >= CONFIDENCE)) continue;
    if (at > level) {
      level = at;
      best = entry;
    }
  }
  if (!best || level < blockLevel) return null;
  return {
    rule: "nsfw image",
    reason:
      `image looks like ${WORD_OF[best.className] ?? String(best.className).toLowerCase()} ` +
      `(${Math.round(best.probability * 100)}% confident)`,
  };
}

/**
 * The packages, with the WebAssembly backend switched on. On a plain CPU it is several
 * times faster than the JavaScript backend, and it needs no native build. A host where
 * WebAssembly is not usable still gets the slower backend.
 */
async function loadEngine(warn) {
  const tf = await import("@tensorflow/tfjs");
  const sharp = (await import("sharp")).default;
  const nsfwjs = await import("nsfwjs");
  try {
    const wasm = await import("@tensorflow/tfjs-backend-wasm");
    const pkg = createRequire(import.meta.url).resolve("@tensorflow/tfjs-backend-wasm/package.json");
    wasm.setWasmPaths(`${path.join(path.dirname(pkg), "dist")}${path.sep}`);
    await tf.setBackend("wasm");
  } catch (error) {
    warn(
      `[nsfw] the WebAssembly backend did not start (${error.message}); ` +
        "using plain JavaScript, which is several times slower",
    );
  }
  await tf.ready();
  return { tf, sharp, nsfwjs, backend: tf.getBackend() };
}

/**
 * Starts the checker, or returns null when it cannot run and has said why. `settings` is
 * config.json's moderation.nsfw block as normalised by src/config.js.
 */
export async function createNsfwWatch({ settings, log, warn }) {
  if (!settings?.enabled) return null;

  let engine;
  let model;
  try {
    engine = await loadEngine(warn);
    model = await engine.nsfwjs.load();
  } catch (error) {
    warn(
      `[nsfw] image checks are off: the local model did not start (${error.message}). ` +
        'Run "npm install" in the bot folder, then restart.',
    );
    return null;
  }
  const { tf, sharp } = engine;

  /** One picture: download it, shrink it to the model's size, and read the scores. */
  const judge = async (url) => {
    const response = await fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    if (!response.ok) throw new Error(`HTTP ${response.status} from the image`);
    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.byteLength > MAX_BYTES) {
      throw new Error(`the image is larger than ${Math.round(MAX_BYTES / 1048576)} MB`);
    }
    const { data, info } = await sharp(bytes, { limitInputPixels: MAX_PIXELS })
      .removeAlpha()
      .resize(SIDE, SIDE, { fit: "fill" })
      .raw()
      .toBuffer({ resolveWithObject: true });
    const image = tf.tensor3d(new Uint8Array(data), [info.height, info.width, 3]);
    let predictions;
    try {
      predictions = await model.classify(image);
    } finally {
      image.dispose();
    }
    return verdictFor(predictions, settings.blockLevel);
  };

  // One picture at a time: two classifications at once would double the memory for no
  // gain, and a burst would only queue up anyway.
  let chain = Promise.resolve();
  // The hour is capped so a member posting walls of pictures cannot keep the process
  // busy. Unlike the old credit cap, this limit protects the host, not an account.
  let checked = [];
  let warnedAt = 0;

  const run = async (message, now) => {
    const urls = imageUrls(message, settings.maxPerMessage);
    if (!urls.length) return null;
    checked = checked.filter((at) => at >= now - 3600_000);

    for (const url of urls) {
      if (checked.length >= settings.maxPerHour) {
        if (now - warnedAt > 3600_000) {
          warnedAt = now;
          warn(
            `[nsfw] ${settings.maxPerHour} images checked in the last hour; skipping more for now ` +
              "(raise moderation.nsfw.maxPerHour if the host keeps up)",
          );
        }
        return null;
      }
      checked.push(now);

      try {
        const verdict = await judge(url);
        if (verdict) return verdict;
      } catch (error) {
        // An image that is gone, too large or unreadable must remove nothing.
        warn(`[nsfw] could not check an image: ${error.message}`);
        return null;
      }
    }
    return null;
  };

  /** The first image over the line, as a verdict for the caller, or null. */
  const scan = (message) => {
    const step = chain.then(() => run(message, Date.now()));
    chain = step.then(
      () => {},
      () => {},
    );
    return step;
  };

  log(
    `nsfw image checks on (local model, ${engine.backend} backend, ` +
      `blocks level ${settings.blockLevel}+, ${settings.maxPerMessage} image(s) per message, ` +
      `${settings.maxPerHour} per hour)`,
  );
  return { scan };
}
