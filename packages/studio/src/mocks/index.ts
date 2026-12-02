/**
 * Mock layer public surface. Components import hooks, types, and lightweight
 * label helpers from "@/mocks". Heavy fixture data (`./fixtures`) is loaded
 * lazily by `data-access.ts` ONLY when mock mode is active, keeping the live
 * Studio initial bundle lean. Tests import `./fixtures` directly.
 */
export * from "./dataset-card";
export * from "./data-access";
export type {
	CompareScenario,
	DatasetScenario,
	GoldenScenario,
	MatrixScenario,
	ProbeScenario,
	RunScenario,
	VersionDiff,
	VersionDiffLine,
} from "./fixtures";
