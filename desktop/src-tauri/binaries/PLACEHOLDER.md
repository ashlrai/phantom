# Sidecar Binaries Placeholder

Tauri's `externalBin` bundler looks here for the triple-suffixed `ashlr` binary.

Expected filename format:  `ashlr-<rust-target-triple>[.exe]`

Examples:
- `ashlr-aarch64-apple-darwin`        (Apple Silicon Mac)
- `ashlr-x86_64-apple-darwin`         (Intel Mac)
- `ashlr-x86_64-pc-windows-msvc.exe`  (Windows x64)
- `ashlr-x86_64-unknown-linux-gnu`    (Linux x64)
- `ashlr-aarch64-unknown-linux-gnu`   (Linux ARM64)

## How to populate

Run the prepare-sidecar script from the `desktop/` directory:

```bash
node scripts/prepare-sidecar.mjs
# or:
# npm run prepare-sidecar
```

The script copies the Bun-compiled binary that `npm run build:binary` (run from
the repository root) writes to `<repo-root>/dist-bin/ashlr`; the older
`<repo-root>/binaries/ashlr-raw` location is still accepted. See
[Build an installable app](../../README.md#build-an-installable-app).
