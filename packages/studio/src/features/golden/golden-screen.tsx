import {
	type Column,
	ConfirmActionPopover,
	DataTable,
	Drawer,
	EntityHeader,
	FilterChips,
	JsonViewer,
	KeyValue,
	type PageSizeOption,
	Pagination,
	Section,
	StateBlock,
	StatusBadge,
	ToneAlert,
	slicePage,
} from "@/components/core";
import { ScreenSkeleton } from "@/components/layout/app-shell";
import { Button } from "@/components/ui/button";
import { BindingCard } from "@/features/shared/binding-card";
import {
	GoldenItemsTable,
	deriveGoldenItemFieldKeys,
} from "@/features/shared/golden-tables";
import { NotFound, ScreenError } from "@/features/shared/screen";
import {
	useApiMode,
	useApproveGoldenSet,
	useGoldenBinding,
	useGoldenSet,
	useProbe,
	useProbeRuns,
	useRun,
} from "@/lib/api";
import { fmtDateTime, fmtRatio } from "@/lib/format";
import { VERDICTS, isOneOf } from "@aqven/db/enums";
import { type GoldenSetItem, StudioApiError } from "@aqven/shared";
import { ArrowRight, CircleCheck } from "lucide-react";
/**
 * Golden binding (/golden/:id) — unified reference header: present/absent,
 * which file, status/asOf/items. File-first: probe Review is the main
 * surface; this screen serves the journal pipeline (set variants with
 * verdict-filtered GoldenSetTable) and full reference access. Variants
 * (file/set/draft/absent/empty/no-binding) are DATA.
 */
import { useState } from "react";
import { Link, useParams } from "react-router-dom";

function GoldenSetTable({ items }: { items: GoldenSetItem[] }) {
	const [verdict, setVerdict] = useState<string>("all");
	const [page, setPage] = useState(1);
	const [pageSize, setPageSize] = useState<PageSizeOption>(10);
	const extraVerdicts = [
		...new Set(
			items.map((i) => String(i.verdict)).filter((v) => !isOneOf(VERDICTS, v)),
		),
	];
	const allVerdicts = [...VERDICTS, ...extraVerdicts];
	const rows =
		verdict === "all" ? items : items.filter((i) => i.verdict === verdict);
	const pageRows = slicePage(rows, page, pageSize);
	const columns: Column<GoldenSetItem>[] = [
		{
			key: "text",
			label: "Item text",
			render: (i) => <span className="text-xs font-medium">{i.text}</span>,
		},
		{
			key: "verdict",
			label: "Verdict",
			render: (i) => (
				<StatusBadge domain="verdict" value={i.verdict} size="xs" />
			),
		},
		{
			key: "rationale",
			label: "Rationale",
			render: (i) => (
				<span className="text-xs text-secondary-foreground">{i.rationale}</span>
			),
		},
		{
			key: "sourceRunId",
			label: "Source run",
			render: (i) => (
				<Link
					to={`/runs/${i.sourceRunId}`}
					className="font-mono text-[11px] text-accent underline-offset-3 hover:underline"
				>
					{i.sourceRunId.slice(0, 8)}
				</Link>
			),
		},
	];
	return (
		<Section
			title={`Journal set (${items.length} items)`}
			subtitle="verdicts from the review pipeline"
		>
			<FilterChips
				groups={[
					{
						id: "verdict",
						label: "Verdict",
						single: true,
						items: [
							{ id: "all", label: `All (${items.length})` },
							...allVerdicts.map((v) => ({
								id: v,
								label: `${v} (${items.filter((i) => i.verdict === v).length})`,
							})),
						],
					},
				]}
				value={{ verdict: [verdict] }}
				onChange={(next) => {
					setVerdict(next.verdict?.[0] ?? "all");
					setPage(1);
				}}
			/>
			{pageRows.length > 0 ? (
				<>
					<DataTable
						columns={columns}
						rows={pageRows}
						rowKey={(i, idx) => `${i.text}-${idx}`}
						stickyFirst
						size="sm"
						total={rows.length}
					/>
					<Pagination
						className="mt-2"
						page={page}
						perPage={pageSize === "all" ? Math.max(1, rows.length) : pageSize}
						pageSize={pageSize}
						onPageSizeChange={setPageSize}
						total={rows.length}
						onPage={setPage}
					/>
				</>
			) : (
				<StateBlock kind="no-results" />
			)}
		</Section>
	);
}

export default function GoldenScreen() {
	const { id = "" } = useParams();
	const binding = useGoldenBinding(id);
	const probe = useProbe(id);
	const set = useGoldenSet(id);
	const latest = useProbeRuns(id, { page: 1, perPage: 1 });
	const latestRunId = latest.data?.items[0]?.id ?? "";
	const latestDetail = useRun(latestRunId);
	const [fileOpen, setFileOpen] = useState(false);
	const approveGolden = useApproveGoldenSet();
	const mode = useApiMode();

	if (binding.loading || probe.loading) return <ScreenSkeleton />;
	if (binding.error)
		return <ScreenError error={binding.error} reload={binding.reload} />;
	if (!probe.data)
		return <NotFound what="Probe" to="/probes" toLabel="Back to Probes" />;
	const b = binding.data;
	if (!b)
		return (
			<ScreenError
				error={new StudioApiError(503, "Golden binding unavailable")}
				reload={binding.reload}
			/>
		);
	const latestRun = latest.data?.items[0] ?? null;

	const headline = !b.bound
		? {
				tone: "neutral" as const,
				sentence:
					"No reference bound. Bind a golden file or journal set to measure coverage and grouping agreement.",
			}
		: b.fileAvailable === false
			? {
					tone: "error" as const,
					sentence: `Reference file missing: ${b.target} (ENOENT). Restore the file to compute coverage.`,
				}
			: b.itemsCount === 0
				? {
						tone: "warning" as const,
						sentence: "Reference is empty — 0 items to match against.",
					}
				: b.status === "draft"
					? {
							tone: "warning" as const,
							sentence: `Reference bound as DRAFT: ${b.target}, ${b.itemsCount} items. Approve before full runs.`,
						}
					: {
							tone: "success" as const,
							sentence: `Reference bound and approved: ${b.target}, ${b.itemsCount} items, asOf ${b.asOf ?? "—"}. Used for coverage and stability.`,
						};

	return (
		<div className="space-y-[var(--sp-5)]">
			<EntityHeader
				breadcrumb={[
					{ label: probe.data.id, to: `/probes/${probe.data.id}` },
					{ label: "Golden binding" },
				]}
				title="Probe reference"
				uuid="definition.golden"
				live={probe}
				subtitle={
					b.kind === "set" ? "journal set pipeline" : "file-first project"
				}
				headline={headline}
				kpis={[
					{
						label: "Reference items",
						value: b.itemsCount ?? 0,
						meter: { kind: "ratio", value: b.itemsCount ? 1 : null },
						secondary: `${
							b.items && b.items.length > 0
								? `fields ${deriveGoldenItemFieldKeys(b.items).join("/") || "reference"}`
								: "reference"
						}, ${b.kind === "set" ? "journal set" : `file ${b.status ?? "unbound"}`}`,
					},
					{
						label: "Coverage (latest run)",
						termKey: "coverage",
						value: fmtRatio(latestRun?.coverage ?? null),
						meter: {
							kind: "ratio",
							value: latestRun?.coverage
								? latestRun.coverage.matched / latestRun.coverage.total
								: null,
						},
						secondary: latestRun?.coverage
							? `${latestRun.coverage.total - latestRun.coverage.matched} missing`
							: "no runs yet",
					},
				]}
				primaryAction={
					<>
						{b.bound &&
							b.kind === "set" &&
							b.status === "draft" &&
							b.goldenId && (
								<ConfirmActionPopover
									title={`Approve draft golden set (${b.asOf ?? "draft"})?`}
									description={`Promotes ${b.target ?? "journal set"} (${b.itemsCount ?? 0} items) from draft to approved immutable reference.`}
									confirmLabel="Approve golden set"
									tone="warning"
									pending={approveGolden.pending}
									disabled={approveGolden.pending || mode === "mocks"}
									disabledReason={
										mode === "mocks"
											? "Mock mode — golden set approval requires the live API."
											: undefined
									}
									error={approveGolden.error?.message ?? null}
									onConfirm={async () => {
										if (!b.goldenId) return false;
										const ok = await approveGolden.approveSet(b.goldenId);
										if (ok) {
											binding.reload();
											set.reload();
											probe.reload();
										}
										return ok;
									}}
								>
									<Button size="sm">
										<CircleCheck aria-hidden /> Approve draft set
									</Button>
								</ConfirmActionPopover>
							)}
						<Button
							size="sm"
							variant={
								b.bound &&
								b.kind === "set" &&
								b.status === "draft" &&
								b.goldenId
									? "outline"
									: "default"
							}
							disabled={!b.bound}
							onClick={() => setFileOpen(true)}
						>
							Open golden file <ArrowRight aria-hidden />
						</Button>
						<Button size="sm" variant="outline" asChild>
							<Link to={`/probes/${probe.data.id}?tab=review`}>
								Probe review <ArrowRight aria-hidden />
							</Link>
						</Button>
					</>
				}
			/>

			{approveGolden.error && (
				<ToneAlert tone="error" title="Golden set approval failed">
					{approveGolden.error.message}
				</ToneAlert>
			)}

			<BindingCard
				binding={b}
				onOpenFile={() => setFileOpen(true)}
				onOpenReview={() => undefined}
			/>

			{b.bound && b.kind === "file" && (
				<ToneAlert tone="info" title="File-first project">
					Here the reference is a file, not a journal set. The main review
					surfaces are{" "}
					<Link
						to={`/probes/${probe.data.id}?tab=review`}
						className="font-medium text-accent underline-offset-3 hover:underline"
					>
						probe Review
					</Link>{" "}
					and the{" "}
					{latestRun ? (
						<Link
							to={`/runs/${latestRun.id}?tab=golden`}
							className="font-medium text-accent underline-offset-3 hover:underline"
						>
							run Golden tab
						</Link>
					) : (
						<span>run Golden tab</span>
					)}
					. /golden/:id remains for the journal pipeline (not a dead section).
				</ToneAlert>
			)}

			{b.bound && b.kind === "file" && b.items && b.items.length > 0 && (
				<GoldenItemsTable
					items={b.items.map((i) => ({
						...i,
						matched: latestDetail.data?.goldenReport?.rows.find(
							(r) => r.goldenId === i.id,
						)?.matched,
					}))}
					report={latestDetail.data?.goldenReport ?? undefined}
					fieldContent={b.fieldContent}
					baseRef={b.target}
					matchedLabel="In latest run"
				/>
			)}

			{b.bound &&
				b.kind === "set" &&
				(set.loading ? (
					<KeyValue>Loading journal set…</KeyValue>
				) : set.error ? (
					<ScreenError error={set.error} reload={set.reload} />
				) : (
					<>
						{/* R48: each version is a structured mini-card, not a
						    «vN status N items» fragment line. */}
						<div className="flex flex-wrap gap-2">
							{(set.data?.versions ?? []).map((v) => (
								<div
									key={v.version}
									className="rounded-md border border-border bg-card px-2.5 py-1.5"
								>
									<div className="flex items-center gap-1.5">
										<span className="text-xs font-semibold">v{v.version}</span>
										<StatusBadge
											domain="goldenSet"
											value={v.status}
											size="xs"
										/>
									</div>
									<div className="mt-0.5 text-[11px] text-secondary-foreground tabular-nums">
										{v.itemsCount} items
									</div>
								</div>
							))}
						</div>
						<GoldenSetTable items={set.data?.items ?? []} />
					</>
				))}

			<Drawer
				open={fileOpen}
				onOpenChange={setFileOpen}
				title={b.target ?? "Golden file"}
				description="Full reference content"
			>
				{b.bound ? (
					<>
						<div className="grid grid-cols-2 gap-x-4 gap-y-2 text-xs">
							<KeyValue>
								File: <b className="text-foreground">{b.target}</b>
							</KeyValue>
							<KeyValue>
								Status:{" "}
								{b.status ? (
									<StatusBadge domain="goldenSet" value={b.status} size="xs" />
								) : (
									<b className="text-foreground">—</b>
								)}
							</KeyValue>
							<KeyValue>
								asOf:{" "}
								<b className="text-foreground">
									{b.asOf ? fmtDateTime(b.asOf) : "—"}
								</b>
							</KeyValue>
							<KeyValue>
								Items:{" "}
								<b className="text-foreground tabular-nums">
									{b.itemsCount ?? 0}
								</b>
							</KeyValue>
						</div>
						<JsonViewer
							data={{
								target: b.target,
								status: b.status,
								asOf: b.asOf,
								items: b.items ?? [],
							}}
							title="reference content (full)"
							defaultOpen
						/>
					</>
				) : (
					<StateBlock kind="no-reference" />
				)}
			</Drawer>
		</div>
	);
}
