# Grok Code VS Code extension

Unofficial VS Code UI for Grok Build via `grok agent stdio` (ACP).

## Commands

- `npm run build` — esbuild extension + webview
- `npm test` — vitest unit tests
- `npm run package` — produce `.vsix`

## Conventions

- Thin client: agent logic stays in the CLI
- Theme via `--vscode-*` CSS variables
- No marketplace publish unless asked
- CLI missing → `cliBootstrap.ts` prompts official install; decline uninstalls extension
- Keep README.md + CHANGELOG.md in sync when shipping user-facing features
- **VSIX hygiene:** only the latest `grok-code-*.vsix` stays in the repo root. Older packages go in `vsix-archive/` (automated by `scripts/package-vsix.ps1` after each package). If packaging another way, move previous root VSIXes into `vsix-archive/` yourself.
