import type { HeroImage } from "@/components/hero206";
import { Button } from "@/components/ui/button";
import { cn } from "cn";
import { ArrowRight, Check, Copy } from "lucide-react";
import { useState } from "react";

interface HeroAqvenProps {
	readonly eyebrow: string;
	readonly heading: string;
	readonly description: string;
	readonly command: string;
	readonly primaryCta: { readonly text: string; readonly url: string };
	readonly secondaryCta: { readonly text: string; readonly url: string };
	readonly image: HeroImage;
	readonly mockupUrl: string;
}

export const HeroAqven = ({
	eyebrow,
	heading,
	description,
	command,
	primaryCta,
	secondaryCta,
	image,
	mockupUrl,
}: HeroAqvenProps) => {
	const [copied, setCopied] = useState(false);

	const copyCommand = () => {
		void navigator.clipboard?.writeText(command);
		setCopied(true);
		setTimeout(() => setCopied(false), 1500);
	};

	return (
		<section className="relative overflow-hidden bg-background">
			<div
				aria-hidden="true"
				className="pointer-events-none absolute inset-0 z-0 bg-[linear-gradient(to_right,var(--color-border)_1px,transparent_1px),linear-gradient(to_bottom,var(--color-border)_1px,transparent_1px)] mask-[radial-gradient(ellipse_80%_70%_at_70%_35%,black_25%,transparent_100%)] bg-size-[4rem_4rem] opacity-45"
			/>
			<div className="relative z-10 container mx-auto px-6 pt-12 pb-16 lg:pt-20 lg:pb-24">
				<div className="grid items-center gap-10 lg:grid-cols-12 lg:gap-12">
					{/* Left: Asymmetric editorial copy stack (max 4 elements, fits above fold) */}
					<header className="flex flex-col items-start gap-5 lg:col-span-5">
						<p className="inline-flex items-center gap-2 font-mono text-xs font-medium tracking-wider text-muted-foreground uppercase">
							<span
								className="size-1.5 rounded-full bg-brand"
								aria-hidden="true"
							/>
							{eyebrow}
						</p>
						<h1 className="text-4xl leading-[1.06] font-semibold tracking-tight text-balance text-foreground md:text-5xl">
							{heading}
						</h1>
						<p className="max-w-[46ch] text-base leading-relaxed text-muted-foreground lg:text-lg">
							{description}
						</p>
						<div className="flex flex-wrap items-center gap-3 pt-1">
							<Button
								asChild
								size="lg"
								className="whitespace-nowrap active:scale-[0.98]"
							>
								<a href={primaryCta.url}>
									{primaryCta.text}
									<ArrowRight className="size-4" aria-hidden="true" />
								</a>
							</Button>
							<Button
								asChild
								variant="outline"
								size="lg"
								className="whitespace-nowrap active:scale-[0.98]"
							>
								<a href={secondaryCta.url}>{secondaryCta.text}</a>
							</Button>
						</div>
						<button
							type="button"
							onClick={copyCommand}
							className="group mt-1 inline-flex max-w-full cursor-pointer items-center gap-2.5 rounded-lg border border-border bg-card px-3.5 py-2 font-mono text-xs text-muted-foreground transition-colors hover:border-foreground/30 hover:text-foreground active:scale-[0.99]"
							aria-label="Copy clone command"
						>
							<span className="text-brand select-none">$</span>
							<span className="truncate">{command}</span>
							{copied ? (
								<Check
									className="size-3.5 shrink-0 text-success"
									aria-hidden="true"
								/>
							) : (
								<Copy
									className="size-3.5 shrink-0 opacity-60 group-hover:opacity-100"
									aria-hidden="true"
								/>
							)}
						</button>
					</header>

					{/* Right: Framed Studio visual anchor */}
					<div className="lg:col-span-7">
						<div
							className={cn(
								"overflow-hidden rounded-xl border border-border bg-card shadow-[0_24px_60px_-24px_rgba(17,17,15,0.16)]",
							)}
						>
							<div className="flex items-center justify-between gap-4 border-b border-border bg-muted/70 px-4 py-2.5">
								<div className="flex items-center gap-1.5" aria-hidden="true">
									<span className="size-2.5 rounded-full bg-border" />
									<span className="size-2.5 rounded-full bg-border" />
									<span className="size-2.5 rounded-full bg-border" />
								</div>
								<span className="truncate rounded-md bg-background px-3 py-0.5 font-mono text-[11px] text-muted-foreground">
									{mockupUrl}
								</span>
								<span className="font-mono text-[11px] text-muted-foreground">
									Studio
								</span>
							</div>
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
						</div>
					</div>
				</div>
			</div>
		</section>
	);
};
