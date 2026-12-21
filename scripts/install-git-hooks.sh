#!/usr/bin/env bash
# Opt-in: installs the malware pre-push check for this clone without replacing existing hooks (husky etc.).
set -e
root="$(git rev-parse --show-toplevel)"; hooks="$(git rev-parse --git-path hooks)"
custom="$(git config --get core.hooksPath || true)"; [ -n "$custom" ] && hooks="$root/$custom"
mkdir -p "$hooks"; target="$hooks/pre-push"; line='bash "$(git rev-parse --show-toplevel)/.githooks/pre-push" || exit 1'
if [ -f "$target" ] && grep -qF '.githooks/pre-push' "$target"; then echo "already installed: $target"; exit 0; fi
if [ -f "$target" ]; then printf '\n# malware-check (added by scripts/install-git-hooks.sh)\n%s\n' "$line" >> "$target"
else printf '#!/usr/bin/env bash\n%s\n' "$line" > "$target"; fi
chmod +x "$target"; echo "installed malware pre-push check -> $target"
