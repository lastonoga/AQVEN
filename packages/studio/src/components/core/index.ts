/**
 * Core component surface (component-architecture §1.1–1.4, reuse map §4).
 * Screens import from "@/components/core"; shadcn primitives stay in
 * "@/components/ui". Custom viz (Sparkline/Heatmap/…) arrives in phase 4.
 */
export { StatusBadge, type StatusBadgeProps } from "./status-badge";
export { statusIcon, STATUS_ICONS } from "./icons";
export {
	TONE_TEXT,
	TONE_BADGE_SOLID,
	TONE_BADGE_SOFT,
	TONE_BADGE_OUTLINE,
	TONE_SURFACE,
	TONE_BORDER,
} from "./tone-classes";
export { Tip } from "./tip";
export {
	ConfirmActionPopover,
	type ConfirmActionPopoverProps,
} from "./confirm-popover";
export { NaBadge } from "./na-badge";
export { GlossaryTerm, LegendRow } from "./glossary-term";
export { Meter, AriMeter, ScoreBar, Delta } from "./meters";
export { KpiCard, KpiStrip, MetaStrip, type KpiLinkTarget } from "./kpi";
export {
	ToneAlert,
	EmptyState,
	StateBlock,
	RunProgress,
	PhaseSteps,
	type StateKind,
} from "./states";
export {
	FreshnessStrip,
	GoldenIndicator,
	VerdictBanner,
} from "./freshness";
export { EntityHeader } from "./entity-header";
export { LiveIndicator, type LiveState } from "./live-indicator";
export {
	DataTable,
	type Column,
	type HeatCell,
} from "./data-table";
export { Drawer } from "./drawer";
export {
	Tabs,
	Segmented,
	FilterChips,
	SearchInput,
	Pagination,
	Toolbar,
	ToolbarSpacer,
	DEFAULT_PAGE_SIZE_OPTIONS,
	ALL_QUERY_PER_PAGE,
	resolveQueryPerPage,
	slicePage,
	normalizePageSizeOptions,
	type TabItem,
	type FilterGroup,
	type PageSizeOption,
} from "./controls";
export {
	PanelHeading,
	Section,
	Card,
	Grid2,
	Grid3,
	AttentionStrip,
	KeyValue,
} from "./layout";
export { CopyButton, UuidCopy } from "./copy";
export { JsonViewer } from "./json-viewer";
export { FieldStructure, type FieldStructureData } from "./field-structure";
export {
	StructuredComparisonCell,
	StructuredValueCell,
	formatFieldValueText,
	isStructuredFieldValue,
	renderOptionalScoreBar,
	stripNullishDeep,
	summarizeStructuredItem,
} from "./structured-value";
export { NoteCard } from "./note-card";
export {
	MediaValue,
	ContentRenderer,
	StructuredContentView,
	resolveMediaSource,
	parseMediaFragments,
	buildMediaFragmentHash,
	containsMediaBlobRef,
	hasSchemaMedia,
	extractTabularMediaPreview,
	type MediaValueProps,
	type ResolvedMediaSource,
	type ResolveMediaOptions,
	type ParsedMediaFragments,
	type TabularMediaPreview,
} from "./content-renderer";
