#!/usr/bin/env bash
# Build dist/unkernel.html: the whole unkernel page (kernels, GL/Vulkan, Debian + Alpine) in one file.
#   KW_TAG=<release tag>   release to take the kernels and images from (default: v0.3.0-261130-3ef745b)
#   KW_DISTROS=debian,alpine   images to embed
#   KW_WISP=<wss url>      the guest's internet proxy (default: .wisp-url if present; none = offline only)
set -euo pipefail
cd "$(dirname "$0")"
mkdir -p assets
TAG="${KW_TAG:-v0.3.0-261130-3ef745b}"
for f in unkernel-up.wasm unkernel-smp.wasm debian.erofs alpine.erofs distros.json virgl.mjs virgl.wasm kwvk-naga.wasm page.json; do
  if [ ! -s "assets/$f" ] || [ -n "${KW_TAG:-}" ]; then curl -fsSL --retry 3 -o "assets/$f" "https://github.com/pithings/unkernel/releases/download/$TAG/$f"; fi
done
if [ -z "${KW_WISP:-}" ] && [ -f .wisp-url ]; then KW_WISP="$(cat .wisp-url)"; fi
export KW_WISP="${KW_WISP:-}"
PNPM="$(command -v pnpm || echo "npx --yes pnpm@12")"
(cd .. && $PNPM install --silent && $PNPM exec vite build -c single/vite.config.ts)
echo "→ $(pwd)/dist/unkernel.html   (serve with: python3 serve.py   for SMP)"
