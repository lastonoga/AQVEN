---
title: Packages API reference
description: Quick lookup of every public TypeScript package and core symbol across @aqven/patterns, @aqven/matching, @aqven/runtime, @aqven/core, @aqven/journal, and @aqven/db.
---

## `@aqven/patterns`

- **Agents, Prompts & Inferences:** `defineAgent(config)`, `definePrompt({ template, vars })`, `collectPromptVariables(tpl)`, `defineInference(spec)`.
- **Workflows & Chain Primitives:** `defineWorkflow({ id, name, input, result, config?, inferences, build })`, `createWorkflowChain`, `andAgent`, `andForEach`, `andMerge`, `andCriticLoop`, `andDivergent`, `andWorkflow`, `andThen`, `andMap`, `andTap`, `andWhen`, `andBranch`, `andAll`, `andRace`, `andGuardrail`, `successfulOutputs`, `requireSingleSuccess`, `outputById`.
- **Schema & Completeness Constraints:** `promptedEnum(name, entries)`, `allowedField(key)`, `withCompleteness(schema, { universe, refs })`, `exactCover({ universe, refs })`, `exactCoverCheck(...)`, `applyPartition(...)`, `nonBlankString`, `nonBlank`, `refsWithin`, `uniqueBy`, `exactlyCovers`, `verify(...)`, `ViolationsError`.
- **Chunking & Dataset Helpers:** `chunkByBudget(items, { maxChars })`, `chunkBySize(items, size)`, `prepareJsonItems({ select })`.

## `@aqven/matching`

- **Primitives:** `exactMatcher`, `normalizedMatcher`, `setMatcher`, `exactSetMatcher`, `embeddingMatcher` (deferred or bound), `customMatcher`.
- **Extractors:** `identityExtractor`, `stemExtractor`, `identifierStemExtractor`, `numbersExtractor`, `tokensExtractor`, `identifiersExtractor`, `normalizeText`, `customExtractor`.
- **Combinators:** `by`, `features` (`allOf`), `anyOf`, `weighted`, `objectMatcher`, `arrayMatcher` (`bipartite | any | all | ordered`), `withNullish` (`mismatch | skip | bothNullMatch`).
- **Grouped Namespaces:** `match.*` and `extract.*`.
- **Merge Engine:** `mergeItems`, `buildMergeResult`, `mergeComponents`, `pickRepresentatives`, `cosineSimilarity`, `bindMatcher`, `hasDeferredMatcher`, `matchingImplementationHash`.

## `@aqven/runtime`, `@aqven/core`, `@aqven/journal`, `@aqven/db`

- **Probes & Evaluation (`@aqven/runtime`):** `defineProbe`, `evaluateProbe`, `pass`, `fail`, `skip`, `coverage`, `resultsCarryInputId`, `noFailedAttempts`, `exactCoverCheck`, `errorRate`, `defineAqvenConfig`, `loadAqvenConfig`, `createProbeRuntime`, `SmokeGateError`, `LlmQueue`, `computeStability`, `computePartitionReport`, `adjustedRandIndex`, `partitionF1`.
- **Core (`@aqven/core`):** `withScope`, `currentScope`, `resolvePolicy`, `classifyError`, `PlatformError`, `contentHash`, `stableStringify`.
- **Journal & DB (`@aqven/journal`, `@aqven/db`):** `Journal`, `createJournalHooks`, `createPlatformDb`, `DEFAULT_DB_URL`, canonical domain-neutral enums (`VERDICTS`, `RUN_STATUSES`, etc.).

## See also

- [CLI command reference](/reference/cli/)
- [MCP server reference](/reference/mcp/)
- [Diagnostic & error code catalog](/reference/diagnostics/)
