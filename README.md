# Inkline Town — `example-inkline-town`

Standalone example app, independently built and released. It was migrated out of the
`holt` monorepo (`apps/inkline-town` at holt `286a30230`) into its own repository, like
`studio` and `design-studio`, keeping only the public `opraying/verx` / `verx/effect`
SDK surface.

TypeScript isometric town simulation rendered live with Three.js/WebGPU.

## Build

```bash
bun install
```

`verx` / `@verx/*` / `@holt/*` are not yet published to npm, so `package.json` links them via relative `file:<path-to-holt>/…` paths to a local `holt` checkout. Adjust those paths to your own `holt` checkout before running `bun install`. Use a `holt` checkout at the matching version; switch these to published versions once holt publishes its npm packages.

App builds (native shells, Hermes bundles, web) go through the `verx` toolchain
manifest `holt.jsonc` in this repo:

```bash
"${HOLT_ROOT:?set HOLT_ROOT to <path-to-holt>}/toolchain/scripts/verx" build . --platform macos
"${HOLT_ROOT:?set HOLT_ROOT to <path-to-holt>}/toolchain/scripts/verx" build . --platform web
```

(Or any installed `verx` binary: `verx build . --platform macos`.)

## Release

Independent of `holt` releases: bump `version` in ``package.json` and in `holt.jsonc`,
then tag `v<version>` in this repository.

## Layout

| Path | Role |
| --- | --- |
| `holt.jsonc` | verx app manifest (`name`/`id`/`entry`/`output`/`platforms`) |
| ``package.json` / `tsconfig.json` | standalone module/package manifest |
| `main.mbt`/`main.tsx` | entry point |

Targets: {targets}.
