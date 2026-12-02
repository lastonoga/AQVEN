import { cn } from "@/lib/utils";
import { Check, Copy } from "lucide-react";
/**
 * CopyButton / UuidCopy — clipboard copy with ✓ feedback (1.2s), then idle.
 * Used in EntityHeader (uuid) and JsonViewer (full JSON).
 */
import { useEffect, useRef, useState } from "react";

export function CopyButton({
	value,
	label,
	className,
}: {
	value: string | (() => string | Promise<string>);
	label?: string;
	className?: string;
}) {
	const [copied, setCopied] = useState(false);
	const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
	useEffect(
		() => () => {
			if (timer.current) clearTimeout(timer.current);
		},
		[],
	);
	const copy = async () => {
		try {
			const text = typeof value === "function" ? await value() : value;
			await navigator.clipboard.writeText(text);
			setCopied(true);
			if (timer.current) clearTimeout(timer.current);
			timer.current = setTimeout(() => setCopied(false), 1200);
		} catch {
			// clipboard unavailable (permissions/insecure context) — stay idle
		}
	};
	return (
		<button
			type="button"
			onClick={copy}
			aria-label={
				copied
					? "Copied"
					: `Copy ${label ?? (typeof value === "string" ? value : "value")}`
			}
			className={cn(
				"inline-flex cursor-pointer items-center gap-1 rounded border border-border bg-muted px-1.5 py-px text-[10px] text-secondary-foreground hover:text-foreground",
				copied && "text-success",
				className,
			)}
		>
			{copied ? (
				<Check aria-hidden className="size-3" />
			) : (
				<Copy aria-hidden className="size-3" />
			)}
			{copied ? "Copied" : (label ?? "Copy")}
		</button>
	);
}

export function UuidCopy({
	uuid,
	className,
}: {
	uuid: string;
	className?: string;
}) {
	return (
		<span
			className={cn(
				"inline-flex items-center gap-1.5 font-mono text-xs text-secondary-foreground",
				className,
			)}
		>
			<span className="break-all">{uuid}</span>
			<CopyButton value={uuid} label="UUID" />
		</span>
	);
}
