import { cn } from "cn";
import { Check, Copy } from "lucide-react";

export interface CliCommandProps {
	readonly command: string;
	readonly className?: string;
}

export const CliCommand = ({ command, className }: CliCommandProps) => (
	<div
		className={cn(
			"inline-flex max-w-full items-center justify-between gap-3 rounded-lg border border-border bg-card px-3.5 py-2 font-mono text-xs text-card-foreground shadow-2xs sm:text-sm",
			className,
		)}
	>
		<span className="flex min-w-0 items-center gap-2">
			<span className="select-none font-semibold text-brand" aria-hidden="true">
				$
			</span>
			<code className="truncate">{command}</code>
		</span>
		<button
			type="button"
			data-copy-command={command}
			aria-label={`Copy command: ${command}`}
			className="group inline-flex shrink-0 cursor-pointer items-center gap-1.5 rounded-md border border-border/80 bg-background px-2 py-1 font-sans text-xs font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
		>
			<Copy
				className="size-3.5 group-data-[copied=true]:hidden"
				aria-hidden="true"
			/>
			<Check
				className="hidden size-3.5 text-emerald-600 group-data-[copied=true]:inline"
				aria-hidden="true"
			/>
			<span className="group-data-[copied=true]:hidden">Copy</span>
			<span className="hidden text-emerald-600 group-data-[copied=true]:inline">
				Copied
			</span>
		</button>
	</div>
);
