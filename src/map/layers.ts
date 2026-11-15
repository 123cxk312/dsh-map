import type { BinaryLayers, LoadedMap } from './types.ts';

/** Anything that carries decoded binary layers: a loaded map or a partial. */
export type LayerCarrier = Pick<LoadedMap, 'walkable' | 'solid' | 'terrain' | 'ladders'>;

/**
 * The binary layers of a loaded map, ready to hash or write.
 *
 * Every hash and write surface goes through this function instead of listing
 * layers by hand. The layer set has changed once already (ladders joined in
 * `dsh-map/hash/2`), and each hand-written list was a place the new layer could
 * be forgotten: a forgotten layer in `freeze` deletes its file, a forgotten
 * layer in `verify` reports a false mismatch. One function cannot disagree with
 * itself.
 *
 * Absent layers stay absent rather than becoming empty arrays: an absent layer
 * contributes nothing to the hash, while an empty one would contribute a
 * zero-length frame and move every map's hash.
 *
 * @param loaded - a loaded map, or any object with the same layer fields.
 * @returns only the layers the map actually carries.
 */
export function layersOf(loaded: LayerCarrier): BinaryLayers {
  return {
    ...(loaded.walkable === undefined ? {} : { walkable: loaded.walkable }),
    ...(loaded.solid === undefined ? {} : { solid: loaded.solid }),
    ...(loaded.terrain === undefined ? {} : { terrain: loaded.terrain }),
    ...(loaded.ladders === undefined ? {} : { ladders: loaded.ladders }),
  };
}
