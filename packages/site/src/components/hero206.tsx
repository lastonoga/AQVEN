import { cn } from "cn";
import {
	ArrowRight,
	ChevronLeft,
	ChevronRight,
	Copy,
	Plus,
	RotateCw,
	Share,
} from "lucide-react";

import { CliCommand } from "@/components/landing/cli-command";
import {
	ScreenshotPlaceholder,
	type ScreenshotPlaceholderProps,
} from "@/components/landing/screenshot-placeholder";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";

interface HeroImageSource {
	readonly type: `image/${string}`;
	readonly srcSet: string;
}

interface HeroImage {
	readonly sources: readonly HeroImageSource[];
	readonly src: string;
	readonly srcSet: string;
	readonly sizes: string;
	readonly alt: string;
	readonly width: number;
	readonly height: number;
}

interface HeroLink {
	text: string;
	url: string;
}

interface HeroLinks {
	primary?: HeroLink;
	secondary?: HeroLink;
}

interface Hero206Props {
	className?: string;
	badge?: string;
	heading: string;
	description: string;
	command?: string;
	buttons?: HeroLinks;
	image?: HeroImage;
	placeholder?: ScreenshotPlaceholderProps;
	mockupUrl: string;
}

const BrowserMockup = ({
	className,
	url,
	image,
	placeholder,
}: {
	className?: string;
	url: string;
	image?: HeroImage;
	placeholder?: ScreenshotPlaceholderProps;
}) => (
	<div
		className={cn(
			"relative w-full overflow-hidden rounded-xl border border-zinc-800 bg-[#0b0c10] text-zinc-200 md:rounded-2xl",
			className,
		)}
	>
		<div className="flex items-center justify-between gap-6 border-b border-zinc-800/90 bg-[#14161c] px-4 py-2.5 md:gap-10 md:px-6 md:py-3 lg:gap-20">
			<div className="flex items-center gap-2">
				<div className="size-2.5 rounded-full bg-red-500/90 md:size-3" />
				<div className="size-2.5 rounded-full bg-amber-400/90 md:size-3" />
				<div className="size-2.5 rounded-full bg-emerald-500/90 md:size-3" />
				<div className="ml-4 hidden items-center gap-1.5 text-zinc-500 lg:flex">
					<ChevronLeft className="size-4" />
					<ChevronRight className="size-4" />
				</div>
			</div>
			<div className="flex w-full max-w-xl items-center justify-center">
				<p className="relative hidden w-full rounded-md border border-zinc-800 bg-[#0d0e13] px-4 py-1 text-center font-mono text-xs tracking-tight text-zinc-400 md:block">
					{url}
					<RotateCw className="absolute top-1.5 right-3 size-3 text-zinc-500" />
				</p>
			</div>
			<div className="flex items-center gap-3.5 text-zinc-500">
				<Share className="size-3.5" />
				<Plus className="size-3.5" />
				<Copy className="size-3.5" />
			</div>
		</div>
		<div className="relative w-full">
			{image ? (
				<picture className="block">
					{image.sources.map((source) => (
						<source
							key={source.type}
							type={source.type}
							srcSet={source.srcSet}
							sizes={image.sizes}
						/>
					))}
					<img
						src={image.src}
						srcSet={image.srcSet}
						sizes={image.sizes}
						alt={image.alt}
						width={image.width}
						height={image.height}
						loading="eager"
						fetchPriority="high"
						decoding="async"
						className="block h-auto w-full"
					/>
				</picture>
			) : placeholder ? (
				<ScreenshotPlaceholder
					{...placeholder}
					aspectClassName={placeholder.aspectClassName ?? "aspect-[16/9]"}
					className="rounded-none border-0"
				/>
			) : null}
		</div>
	</div>
);

const Hero206 = ({
	className,
	badge,
	heading,
	description,
	command,
	buttons,
	image,
	placeholder,
	mockupUrl,
}: Hero206Props) => (
	<section className={cn("relative overflow-hidden bg-background", className)}>
		<div
			aria-hidden="true"
			className="pointer-events-none absolute inset-0 z-0 bg-[linear-gradient(to_right,var(--color-border)_1px,transparent_1px),linear-gradient(to_bottom,var(--color-border)_1px,transparent_1px)] mask-[linear-gradient(to_bottom,transparent_0%,transparent_16%,black_30%,black_68%,transparent_100%)] bg-size-[4.5rem_4.5rem] opacity-50"
		/>
		<div
			aria-hidden="true"
			className="pointer-events-none absolute inset-x-0 top-0 z-0 h-48 bg-linear-to-b from-background from-35% to-transparent md:h-56"
		/>
		<div className="relative z-10 container mx-auto px-6 pt-10 pb-14 lg:pt-14 lg:pb-20">
			<header className="mx-auto flex max-w-4xl flex-col items-center gap-5 text-center">
				{badge && <Badge variant="outline">{badge}</Badge>}
				<h1 className="text-4xl font-semibold tracking-tight text-balance text-foreground md:text-5xl lg:text-6xl">
					{heading}
				</h1>
				<p className="mx-auto max-w-3xl text-balance text-muted-foreground lg:text-lg">
					{description}
				</p>
				<div className="flex w-full flex-col justify-center gap-2.5 sm:flex-row">
					{buttons?.primary && (
						<Button asChild size="lg" className="w-full sm:w-auto">
							<a href={buttons.primary.url}>
								{buttons.primary.text}
								<ArrowRight className="size-4" />
							</a>
						</Button>
					)}
					{buttons?.secondary && (
						<Button
							asChild
							variant="outline"
							size="lg"
							className="w-full sm:w-auto"
						>
							<a href={buttons.secondary.url}>{buttons.secondary.text}</a>
						</Button>
					)}
				</div>
				{command && <CliCommand command={command} />}
			</header>
			<div className="relative mx-auto mt-10 max-w-6xl lg:mt-12">
				<BrowserMockup
					className="shadow-[0_24px_60px_-15px_rgba(0,0,0,0.22)]"
					url={mockupUrl}
					image={image}
					placeholder={placeholder}
				/>
			</div>
		</div>
	</section>
);

export { Hero206 };
export type { HeroImage, HeroImageSource };
