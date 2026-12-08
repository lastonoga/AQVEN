/**
 * Studio app — real product routing (react-router), lazy screens.
 * Navigation by entity lives in AppShell (Overview / Probes / Datasets);
 * entity screens carry breadcrumb + content tabs. The mockup's screen
 * tabs / state switcher / HI-FI banner are dev scaffolding and are NOT
 * built here.
 */
import { lazy } from "react";
import { BrowserRouter, Route, Routes } from "react-router-dom";
import { AppShell } from "./components/layout/app-shell";
import { NotFound } from "./features/shared/screen";

const OverviewScreen = lazy(
	() => import("./features/overview/overview-screen"),
);
const ProbesScreen = lazy(() => import("./features/probes/probes-screen"));
const ProbeScreen = lazy(() => import("./features/probe/probe-screen"));
const PipelinesScreen = lazy(
	() => import("./features/pipelines/pipelines-screen"),
);
const PipelineScreen = lazy(
	() => import("./features/pipelines/pipeline-screen"),
);
const PipelineRunScreen = lazy(
	() => import("./features/pipelines/pipeline-run-screen"),
);
const RunScreen = lazy(() => import("./features/run/run-screen"));
const CompareScreen = lazy(() => import("./features/compare/compare-screen"));
const MatrixScreen = lazy(() => import("./features/matrix/matrix-screen"));
const GoldenScreen = lazy(() => import("./features/golden/golden-screen"));
const DatasetsScreen = lazy(
	() => import("./features/datasets/datasets-screen"),
);
const DatasetScreen = lazy(() => import("./features/datasets/dataset-screen"));
const SystemScreen = lazy(() => import("./features/system/system-screen"));

function App() {
	return (
		<BrowserRouter>
			<Routes>
				<Route element={<AppShell />}>
					<Route index element={<OverviewScreen />} />
					<Route path="probes" element={<ProbesScreen />} />
					<Route path="probes/:id" element={<ProbeScreen />} />
					<Route path="pipelines" element={<PipelinesScreen />} />
					<Route path="pipelines/:id" element={<PipelineScreen />} />
					<Route path="pipeline-runs/:id" element={<PipelineRunScreen />} />
					<Route path="runs/:id" element={<RunScreen />} />
					<Route path="compare" element={<CompareScreen />} />
					<Route path="matrix/:id" element={<MatrixScreen />} />
					<Route path="golden/:id" element={<GoldenScreen />} />
					<Route path="datasets" element={<DatasetsScreen />} />
					<Route path="datasets/*" element={<DatasetScreen />} />
					<Route path="system" element={<SystemScreen />} />
					<Route path="*" element={<NotFound what="Page" />} />
				</Route>
			</Routes>
		</BrowserRouter>
	);
}

export default App;
