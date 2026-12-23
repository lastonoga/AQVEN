import { cn } from "cn";
import { Image as ImageIcon } from "lucide-react";

export interface ScreenshotPlaceholderProps {
	/** Short slot identifier shown in the top-left pill, e.g. "01 · Studio Overview" */
	slot: string;
	/** Human-readable title describing the screenshot that will be placed here */
	title: string;
	/** Optional subtitle explaining what UI state to capture */
	description?: string;
	/** Recommended aspect ratio class, e.g. "aspect-[16/10]" or "aspect-video" */
	aspectClassName?: string;
	/** Optional recommended dimensions label, e.g. "1440 × 900" */
	dimensions?: string;
	className?: string;
}

export const ScreenshotPlaceholder = ({
	slot,
	title,
	description,
	aspectClassName = "aspect-video",
	dimensions = "1440 × 900",
	className,
}: ScreenshotPlaceholderProps) => (
	<div
		className={cn(
			"relative flex w-full flex-col items-center justify-center overflow-hidden rounded-xl border border-dashed border-border/80 bg-[#11110f] px-6 py-8 text-center",
			aspectClassName,
			className,
		)}
	>
		<div
			aria-hidden="true"
			className="pointer-events-none absolute inset-0 bg-[linear-gradient(to_right,rgba(255,255,255,0.035)_1px,transparent_1px),linear-gradient(to_bottom,rgba(255,255,255,0.035)_1px,transparent_1px)] bg-size-[2rem_2rem]"
		/>
		<div className="relative z-10 flex max-w-md flex-col items-center gap-3">
			<span className="inline-flex items-center gap-2 rounded-full border border-border/80 bg-card/90 px-3 py-1 font-mono text-[11px] font-medium tracking-wider text-muted-foreground uppercase">
				<span className="size-1.5 rounded-full bg-brand" aria-hidden="true" />
				Screenshot placeholder · {slot}
			</span>
			<div className="flex size-11 items-center justify-center rounded-xl border border-border/70 bg-card text-muted-foreground">
				<ImageIcon className="size-5" aria-hidden="true" />
			</div>
			<div className="space-y-1">
				<p className="text-sm font-semibold tracking-tight text-foreground sm:text-base">
					{title}
				</p>
				{description && (
					<p className="text-xs leading-relaxed text-muted-foreground sm:text-sm">
						{description}
					</p>
				)}
			</div>
			<span className="font-mono text-[11px] text-muted-foreground/75">
				{dimensions}
			</span>
		</div>
	</div>
);

export interface StudioScreenshotProps {
	/** Base filename inside /screenshots/, e.g. "studio-run-golden" */
	name: string;
	alt: string;
	className?: string;
}

const SCREENSHOT_DIMENSIONS: Readonly<
	Record<string, readonly [width: number, height: number]>
> = {
	"crop-ari-heatmap": [1400, 911],
	"crop-attempt-trace": [1500, 1376],
	"crop-compare-kpis": [1400, 963],
	"crop-golden-diff": [1400, 1079],
	"crop-hero-run": [1500, 1038],
	"crop-matrix-flaky": [1400, 657],
};

export const StudioScreenshot = ({
	name,
	alt,
	className,
}: StudioScreenshotProps) => {
	const [width, height] = SCREENSHOT_DIMENSIONS[name] ?? [1600, 1000];
	return (
		<picture
			className={cn(
				"block w-full overflow-hidden rounded-xl border border-border bg-[#0b0c10] shadow-sm",
				className,
			)}
		>
			<source
				type="image/webp"
				srcSet={`/screenshots/${name}.webp`}
				width={width}
				height={height}
			/>
			<img
				src={`/screenshots/${name}.png`}
				alt={alt}
				width={width}
				height={height}
				loading="lazy"
				decoding="async"
				className="block h-auto w-full"
			/>
		</picture>
	);
};
