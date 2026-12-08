# AGENTS.md

## Development

- Use the pnpm version declared in `package.json`. Install with `pnpm install --frozen-lockfile --ignore-scripts`.
- Follow the public Mearl Provider contract. Use `launch` to start a target and `attach` to connect to an existing target. Preserve target ownership on detach and keep platform-specific transport and actions in their existing modules.
- Keep the Chinese and English READMEs aligned. Report hardware verification separately from automated checks. Keep references to external iOS implementations in the README acknowledgments.
- Run `pnpm typecheck`, `pnpm test`, `pnpm build`, and `pnpm pack`. Smoke-test the packaged Provider and any changed device workflow before release.

## Delivery

- Follow the [Mearl delivery rules for standalone Providers](https://github.com/mearlhq/mearl/blob/main/docs/releases.en.md#standalone-providers). Use [the release entry point](RELEASING.md) for publication.
