/**
 * Tone → Tailwind class maps (aqvendark tokens). Single place where the five
 * presentation tones become classes; components never hardcode tone colors.
 * Solid = filled badge; soft = 15% tint (research §4 recommendation);
 * outline = transparent with tone border/text.
 */
import type { Tone } from "@aqven/shared";

export const TONE_TEXT: Record<Tone, string> = {
	success: "text-success",
	warning: "text-warning",
	error: "text-error",
	info: "text-info",
	neutral: "text-secondary-foreground",
};

export const TONE_BADGE_SOLID: Record<Tone, string> = {
	success: "bg-success text-success-foreground",
	warning: "bg-warning text-warning-foreground",
	error: "bg-error text-error-foreground",
	info: "bg-info text-info-foreground",
	neutral: "bg-secondary text-secondary-foreground",
};

export const TONE_BADGE_SOFT: Record<Tone, string> = {
	success: "bg-success/15 text-success border-success/30",
	warning: "bg-warning/15 text-warning border-warning/30",
	error: "bg-error/15 text-error border-error/30",
	info: "bg-info/15 text-info border-info/30",
	neutral: "bg-secondary text-secondary-foreground border-border",
};

export const TONE_BADGE_OUTLINE: Record<Tone, string> = {
	success: "bg-transparent border-success text-success",
	warning: "bg-transparent border-warning text-warning",
	error: "bg-transparent border-error text-error",
	info: "bg-transparent border-info text-info",
	neutral: "bg-transparent border-input text-secondary-foreground",
};

/** Alert/banner surface: tone-tinted border + background (mockup du-alert). */
export const TONE_SURFACE: Record<Tone, string> = {
	success: "border-success/40 bg-success/7",
	warning: "border-warning/40 bg-warning/7",
	error: "border-error/45 bg-error/8",
	info: "border-info/40 bg-info/7",
	neutral: "border-input bg-card",
};

/** Verdict banner border only (content stays foreground). */
export const TONE_BORDER: Record<Tone, string> = {
	success: "border-success/30",
	warning: "border-warning/30",
	error: "border-error/30",
	info: "border-info/30",
	neutral: "border-input",
};
