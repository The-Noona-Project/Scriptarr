/** @file Bounded, metadata-free trivia cover variants with reproducible hashes. */
import sharp from "sharp";
import {createHash} from "node:crypto";

/** Create a small per-runtime artwork cache; no binary content enters shared state.
 * @param {object} sage Brokered artwork client.
 * @returns {Function} Frozen artwork resolver.
 */
export const createTriviaArtwork = sage => {
  const cache = new Map();
  return async round => {
    if (cache.has(round.id)) return cache.get(round.id);
    const {buffer} = await sage.getTriviaArtwork(round.id);
    const source = sharp(buffer, {limitInputPixels: 40_000_000}).rotate();
    const full = await source.clone().resize({width: 600, height: 600, fit: "inside", withoutEnlargement: true}).webp({quality: 85}).toBuffer();
    const hash = createHash("sha256").update(full).digest("hex");
    if (round.artwork?.hash && round.artwork.hash !== hash) throw new Error("The published artwork cannot be restored.");
    const recipe = "central60-v1-webp85-600";
    if (round.artwork?.recipe && round.artwork.recipe !== recipe) throw new Error("Unknown published artwork recipe.");
    const metadata = await sharp(full).metadata();
    const width = Math.max(1, Math.floor(metadata.width * .6)), height = Math.max(1, Math.floor(metadata.height * .6));
    const crop = sharp(full).extract({left: Math.floor((metadata.width - width) / 2), top: Math.floor((metadata.height - height) / 2), width, height});
    const clues = await Promise.all([12, 7, 3].map(sigma => crop.clone().blur(sigma).webp({quality: 85}).toBuffer()));
    const result = {hash, recipe, full, clues};
    cache.set(round.id, result);
    while (cache.size > 3) cache.delete(cache.keys().next().value);
    return result;
  };
};
