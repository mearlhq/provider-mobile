# AGENTS.md

## Development

- Use the pnpm version declared in `package.json`. Install with `pnpm install --frozen-lockfile --ignore-scripts`.
- Follow the public Mearl Provider contract. Use `launch` to start a target and `attach` to connect to an existing target. Preserve target ownership on detach and keep platform-specific transport and actions in their existing modules.
- Keep the Chinese and English READMEs aligned. Report hardware verification separately from automated checks. Keep references to external iOS implementations in the README acknowledgments.
- Run `pnpm typecheck`, `pnpm test`, `pnpm build`, and `pnpm pack`. Smoke-test the packaged Provider and any changed device workflow before release.

## Delivery

- Develop directly on `main` when permitted. Use a `codex/` branch only when branch protection, required review, or unrelated changes make isolation necessary.
- Use concise English Conventional Commit messages. Verify the exact remote candidate, follow CI to completion, and follow [RELEASING.md](RELEASING.md) to publish the verified archive.
