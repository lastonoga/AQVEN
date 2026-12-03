/**
 * Backwards-compatible re-export for mock tests and dev gallery.
 * Production code imports directly from `@/lib/api` and `@aqven/shared`.
 */
export * from "../lib/api";
export { mockApi } from "./mock-api";
export type {
	AcceptSmokeInput,
	AcceptanceRecordView,
	AcceptanceView,
	GoldenSetData,
	LaunchResult,
	RunActionName,
	RunControlStatus,
	VersionDiff,
	VersionDiffLine,
} from "@aqven/shared";
