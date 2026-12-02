import { contentHash } from "@aqven/core";

/** Semantic version of the matching algorithm implementation. Bump when
 * matching, normalization, or clustering semantics change in a way that
 * should invalidate persisted stability fingerprints. */
export const MATCHING_ALGORITHM_VERSION = "2.0.0" as const;

/** Deterministic implementation fingerprint for stability and durable merge
 * replay without startup filesystem I/O. Intentionally NOT an input to
 * embedderIdentityKey or persisted vector-cache identity. */
export const matchingImplementationHash: string = contentHash({
	version: MATCHING_ALGORITHM_VERSION,
});
