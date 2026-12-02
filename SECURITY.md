# Security policy

## Supported versions

AQVEN is in alpha. Only the latest release of the [`@aqven/*`](https://www.npmjs.com/org/aqven) packages on npm receives security fixes.

## Reporting a vulnerability

Please do not open a public issue for a vulnerability. Report it privately through GitHub:
**Security -> Report a vulnerability** on [lastonoga/AQVEN](https://github.com/lastonoga/AQVEN/security/advisories/new).

Include the `@aqven/*` package version, Node.js version, what an attacker can do, and the steps to reproduce.

## Scope

AQVEN runs locally on your machine: the CLI, Studio UI, and stdio MCP server run locally (`127.0.0.1` by default for HTTP endpoints). Reports that matter most:
- Cross-origin or local privilege escalation reaching the Studio API or UI server
- Arbitrary code execution from untrusted dataset JSON or trace artifacts
- Leaks of provider keys from `.env` into `.aqven/` journals, SQLite traces, or Studio payloads
