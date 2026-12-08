/**
 * lucide icon registry for status domains (component-architecture §5).
 * lib/tones carries icon NAMES as data; rendering resolves them here.
 * Unknown name → CircleHelp (neutral, never dropped).
 */
import {
	Ban,
	Bot,
	Check,
	Circle,
	CircleCheck,
	CircleDashed,
	CircleHelp,
	CircleX,
	FlaskConical,
	Layers,
	LoaderCircle,
	type LucideIcon,
	MessageSquare,
	Minus,
	PauseCircle,
	RotateCw,
	TriangleAlert,
	Wrench,
} from "lucide-react";

export const STATUS_ICONS: Record<string, LucideIcon> = {
	LoaderCircle,
	CircleCheck,
	CircleX,
	Ban,
	Minus,
	RotateCw,
	TriangleAlert,
	CircleDashed,
	Check,
	Wrench,
	Circle,
	CircleHelp,
	FlaskConical,
	Layers,
	Bot,
	MessageSquare,
	PauseCircle,
};

export function statusIcon(name: string): LucideIcon {
	return STATUS_ICONS[name] ?? CircleHelp;
}
