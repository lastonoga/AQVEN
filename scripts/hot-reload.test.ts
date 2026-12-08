import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";

for (const script of ["scripts/api-dev.sh", "scripts/ui-dev.sh"]) {
	test(`${script} uses tsx watch with session-independent process ownership`, () => {
		assert.equal(existsSync(script), true, `${script} must exist`);
		const body = readFileSync(script, "utf8");
		assert.match(body, /watch', '--env-file=\.env/);
		assert.match(body, /start_new_session=True|os\.setsid\(\)/);
		assert.match(body, /PIDFILE=/);
		assert.match(body, /ui\.log|api\.log/);
		assert.doesNotMatch(body, /pkill/);
	});
}
