import { realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runCli } from "./cli/main";

export * from "./cli/main";

const isMainModule = (() => {
	const entryArg = process.argv[1];
	if (!entryArg) return false;
	try {
		return (
			realpathSync(path.resolve(entryArg)) ===
			realpathSync(path.resolve(fileURLToPath(import.meta.url)))
		);
	} catch {
		try {
			return (
				path.resolve(entryArg) === path.resolve(fileURLToPath(import.meta.url))
			);
		} catch {
			return false;
		}
	}
})();

if (isMainModule) {
	runCli().then(
		(code) => {
			process.exitCode = code;
		},
		(error: unknown) => {
			console.error(error instanceof Error ? error.message : String(error));
			process.exitCode = 1;
		},
	);
}
