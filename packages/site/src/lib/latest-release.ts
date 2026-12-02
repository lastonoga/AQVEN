import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

export type Release = {
	readonly version: string;
	readonly released: string;
	readonly releasedIso: string;
	readonly url: string;
};

const REPO_RELEASES = "https://github.com/lastonoga/AQVEN/releases";
const ROOT_PKG = resolve(process.cwd(), "../../package.json");

const resolveLatestRelease = async (): Promise<Release | null> => {
	if (!existsSync(ROOT_PKG)) return null;
	try {
		const pkg = JSON.parse(readFileSync(ROOT_PKG, "utf8")) as {
			version?: string;
		};
		if (!pkg.version) return null;
		const now = new Date();
		const formatted = new Intl.DateTimeFormat("en", {
			month: "short",
			day: "numeric",
			year: "numeric",
			timeZone: "UTC",
		}).format(now);
		return {
			version: pkg.version,
			released: formatted,
			releasedIso: now.toISOString(),
			url: REPO_RELEASES,
		};
	} catch {
		return null;
	}
};

export const latestRelease: Promise<Release | null> = resolveLatestRelease();
