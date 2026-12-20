/**
 * lucide icon registry for status domains (component-architecture §5).
 * lib/tones carries icon NAMES as data; rendering resolves them here.
 * Unknown name → CircleHelp (neutral, never dropped).
 */
import {
	Activity,
	Ban,
	Bot,
	Check,
	Circle,
	CircleCheck,
	CircleDashed,
	CircleHelp,
	CircleX,
	Clock,
	FlaskConical,
	Info,
	Layers,
	LoaderCircle,
	type LucideIcon,
	MessageSquare,
	Minus,
	PauseCircle,
	Power,
	RotateCw,
	ShieldAlert,
	TriangleAlert,
	WifiOff,
	Wrench,
} from "lucide-react";

export const STATUS_ICONS: Record<string, LucideIcon> = {
	Activity,
	LoaderCircle,
	CircleCheck,
	CircleX,
	Ban,
	Minus,
	RotateCw,
	TriangleAlert,
	CircleDashed,
	Check,
	Clock,
	Info,
	Wrench,
	Circle,
	CircleHelp,
	FlaskConical,
	Layers,
	Bot,
	MessageSquare,
	PauseCircle,
	Power,
	ShieldAlert,
	WifiOff,
};

export function statusIcon(name: string): LucideIcon {
	return STATUS_ICONS[name] ?? CircleHelp;
}
