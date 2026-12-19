/**
 * Largest image the SERVER will accept, counted in characters of the data URL (base64 is ~4/3 of the bytes).
 * The phone shrinks every photo to fit well under these (see imageUtils.ts) before it is sent, so the two sides must
 * agree: change them here and both follow.
 */
export const PROFILE_IMAGE_MAX_CHARS = 450_000;
export const PROPERTY_IMAGE_MAX_CHARS = 600_000;
