# example-inkline-town

Standalone example repository (`opraying/example-inkline-town`), migrated from `holt` `apps/inkline-town`.
Sibling of `holt`, `studio` and `design-studio` under `boom/`; build and release independently.

- Consume only public SDKs (`opraying/verx`, `verx/effect` for MoonBit; `verx` / `@verx/*` / `@holt/*` published/linked packages for TS). Never import `opraying/holt/*` internals.
- Check before committing: `bun install`, then `../holt/toolchain/scripts/verx build . --platform macos`.
- Temp files go in `scratchpad/` (gitignored); never commit `node_modules/`, `_build/`, `.build/`, `.mooncakes/` or `dist/`.
- Version lives in this repo (`moon.mod`/`package.json` + `holt.jsonc`); tag releases here, not in `holt`.
