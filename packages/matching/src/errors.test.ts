import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
	AqvenConfigError,
	AqvenError,
	AqvenInvariantError,
	AqvenStateError,
	AqvenValidationError,
} from "@aqven/core";
import {
	EmbeddingContractError,
	ExhaustiveMatchError,
	MatcherConfigError,
	MatcherExecutionError,
	MergeContractError,
	assertThreshold,
	buildMergeResult,
	cosineSimilarity,
	features,
	resolveEmbedder,
} from "./index";

describe("matching typed errors", () => {
	test("error classes extend AqvenError hierarchy with expected codes and undefined retryable", () => {
		const configErr = new MatcherConfigError("bad config");
		assert.ok(configErr instanceof AqvenError);
		assert.ok(configErr instanceof AqvenConfigError);
		assert.ok(configErr instanceof MatcherConfigError);
		assert.equal(configErr.code, "matcher_config_error");
		assert.equal(configErr.retryable, undefined);
		assert.equal(configErr.isRetryable, undefined);

		const execErr = new MatcherExecutionError("bad score");
		assert.ok(execErr instanceof AqvenError);
		assert.ok(execErr instanceof AqvenValidationError);
		assert.ok(execErr instanceof MatcherExecutionError);
		assert.equal(execErr.code, "matcher_execution_error");
		assert.equal(execErr.retryable, undefined);
		assert.equal(execErr.isRetryable, undefined);

		const embedErr = new EmbeddingContractError("bad vector");
		assert.ok(embedErr instanceof AqvenError);
		assert.ok(embedErr instanceof AqvenValidationError);
		assert.ok(embedErr instanceof EmbeddingContractError);
		assert.equal(embedErr.code, "embedding_contract_error");
		assert.equal(embedErr.retryable, undefined);
		assert.equal(embedErr.isRetryable, undefined);

		const mergeErr = new MergeContractError("bad partition");
		assert.ok(mergeErr instanceof AqvenError);
		assert.ok(mergeErr instanceof AqvenStateError);
		assert.ok(mergeErr instanceof MergeContractError);
		assert.equal(mergeErr.code, "merge_contract_error");
		assert.equal(mergeErr.retryable, undefined);
		assert.equal(mergeErr.isRetryable, undefined);

		const exhaustiveErr = new ExhaustiveMatchError("unreachable");
		assert.ok(exhaustiveErr instanceof AqvenError);
		assert.ok(exhaustiveErr instanceof AqvenInvariantError);
		assert.ok(exhaustiveErr instanceof ExhaustiveMatchError);
		assert.equal(exhaustiveErr.code, "exhaustive_match_error");
		assert.equal(exhaustiveErr.retryable, undefined);
		assert.equal(exhaustiveErr.isRetryable, undefined);
	});

	test("public matching APIs throw typed AqvenError subclasses while preserving exact messages", () => {
		assert.throws(
			() => assertThreshold(2),
			(err: unknown) =>
				err instanceof MatcherConfigError &&
				err.code === "matcher_config_error" &&
				/matcher threshold must be a finite number between 0 and 1; received 2/.test(
					err.message,
				),
		);

		assert.throws(
			() => features({}),
			(err: unknown) =>
				err instanceof MatcherConfigError &&
				err.message === "features requires at least one feature",
		);

		assert.throws(
			() => cosineSimilarity([1, 0], [1, 0, 0]),
			(err: unknown) =>
				err instanceof MatcherExecutionError &&
				err.code === "matcher_execution_error" &&
				err.message === "embedding vector dimension mismatch: 2 !== 3",
		);

		assert.throws(
			() => resolveEmbedder({} as never),
			(err: unknown) =>
				err instanceof EmbeddingContractError &&
				err.code === "embedding_contract_error" &&
				err.message ===
					"embeddingMatcher requires an embedder function, EmbeddingAdapter, or AI SDK EmbeddingModel",
		);

		assert.throws(
			() =>
				buildMergeResult([{ index: 0, writerId: "0", item: "a" }], [], () => [
					[5],
				]),
			(err: unknown) =>
				err instanceof MergeContractError &&
				err.code === "merge_contract_error" &&
				err.message === "clusterFn index 5 is out of bounds [0, 1)",
		);
	});
});
