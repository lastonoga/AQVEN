---
title: Packages API reference
description: Quick lookup of every public TypeScript package and core symbol across @aqven/patterns, @aqven/matching, @aqven/runtime, @aqven/core, @aqven/journal, and @aqven/db.
---

## `@aqven/patterns`

- **Agents, Prompts & Inferences:** `defineAgent(config)` (accepts any AI SDK `LanguageModelV3`, heterogeneous `PlatformModelFallbackEntry[]`, and AI SDK v6 `ProviderTool`s), `definePrompt({ template, vars })`, `collectPromptVariables(tpl)`, `defineInference(spec)`, `buildInterleavedMediaMessages(renderedPrompt, items, options)`.
- **Workflows, HITL & Chain Primitives:** `defineWorkflow({ id, name, input, result, suspendSchema?, resumeSchema?, config?, inferences, build })`, `createWorkflowChain`, `createStepSuspendController`, `isWorkflowControlSignal`, `andAgent`, `andForEach`, `andMerge`, `andCriticLoop`, `andDivergent`, `andWorkflow`, `andThen`, `andMap`, `andTap`, `andWhen`, `andBranch`, `andAll`, `andRace`, `andGuardrail`, `successfulOutputs`, `requireSingleSuccess`, `outputById`.
- **Schema & Completeness Constraints:** `promptedEnum(name, entries)`, `allowedField(key)`, `withCompleteness(schema, { universe, refs })`, `exactCover({ universe, refs })`, `exactCoverCheck(...)`, `applyPartition(...)`, `nonBlankString`, `nonBlank`, `refsWithin`, `uniqueBy`, `exactlyCovers`, `verify(...)`, `ViolationsError`.
- **Chunking & Dataset Helpers:** `chunkByBudget(items, { maxChars })`, `chunkBySize(items, size)`, `prepareJsonItems({ select })`.

## `@aqven/matching`

- **Primitives:** `exactMatcher`, `normalizedMatcher`, `setMatcher`, `exactSetMatcher`, `embeddingMatcher` (deferred or bound), `customMatcher`.
- **Extractors:** `identityExtractor`, `stemExtractor`, `identifierStemExtractor`, `numbersExtractor`, `tokensExtractor`, `identifiersExtractor`, `normalizeText`, `customExtractor`.
- **Combinators:** `by`, `features` (`allOf`), `anyOf`, `weighted`, `objectMatcher`, `arrayMatcher` (`bipartite | any | all | ordered`), `withNullish` (`mismatch | skip | bothNullMatch`).
- **Grouped Namespaces:** `match.*` and `extract.*`.
- **Merge Engine:** `mergeItems`, `buildMergeResult`, `mergeComponents`, `pickRepresentatives`, `cosineSimilarity`, `bindMatcher`, `hasDeferredMatcher`, `matchingImplementationHash`.

## `@aqven/runtime`, `@aqven/core`, `@aqven/journal`, `@aqven/db`

- **Probes, Pipelines & Evaluation (`@aqven/runtime`):** `defineProbe`, `definePipeline` (`chain.andProbe`, `chain.andAll`, `chain.andPipeline`, `chain.andThen`), `validatePipelineDefinition`, `validatePipelineBatchReadiness`, `inspectZodMediaFields`, `selfTestPipeline`, `selfTestPipelineBatch`, `runPipeline`, `syncPipelineBatches`, `resumePipelineHitl`, `retryPipelineRun`, `discoverPipelines`, `StageBlockedError`, `createHttpBatchTransport`, `createMockBatchTransport`, `BatchWaveCollector`, `BatchTransport`, `BatchTransportCapabilities`, `AqvenBatchConfig`, `evaluateProbe`, `check.*`, `metric.*`, `pass`, `fail`, `skip`, `coverage`, `resultsCarryInputId`, `noFailedAttempts`, `exactCoverCheck`, `errorRate`, `defineAqvenConfig`, `loadAqvenConfig`, `wrapEmbedderWithQueue`, `resolveWorkflowMaxInFlight`, `createProbeRuntime`, `SmokeGateError`, `LlmQueue`, `computeStability`, `computePartitionReport`, `adjustedRandIndex`, `partitionF1`.
- **Core & Error Registry (`@aqven/core`):** `withScope`, `currentScope`, `resolvePolicy`, `classifyError`, `PlatformError` (`RateLimitedError`, `ProviderUnavailableError`, `UpstreamServerError`, `AttemptTimeoutError`, `NetworkError`, `ContentBlockedError`, `ContextLengthExceededError`, `InvalidRequestError`, `AbortRunError`, `SchemaValidationError`, `OutputParseError`, `OutputTruncatedError`), `contentHash`, `stableStringify`.
- **Journal & DB (`@aqven/journal`, `@aqven/db`):** `Journal`, `createJournalHooks`, `createPlatformDb`, `DEFAULT_DB_URL`, canonical domain-neutral enums (`VERDICTS`, `RUN_STATUSES`, `PIPELINE_RUN_STATUSES`, `PIPELINE_EXECUTION_MODES`, `STAGE_CHECK_POLICIES`, `BATCH_JOB_STATUSES`, `BATCH_ITEM_STATUSES`, `BATCH_STAGE_MODES`, etc.).

## See also

- [CLI command reference](/reference/cli/)
- [MCP server reference](/reference/mcp/)
- [Diagnostic & error code catalog](/reference/diagnostics/)
