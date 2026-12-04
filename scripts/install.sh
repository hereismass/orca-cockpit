#!/bin/bash
# cockpit's install, run from a clone: ./scripts/install.sh
#
# Checks macOS, git, gh and the Orca CLI; finds Node 26 or later (the one on the PATH, else nvm's
# newest); enables pnpm through corepack if needed; installs and builds under that Node; writes
# the `cockpit` wrapper in ~/.local/bin, naming that Node's binary and this clone's dist/cli.js;
# copies the plugin and asks Orca to install it, never approving it. Safe to run again. Later
# updates: `cockpit update`.
set -euo pipefail

MIN_NODE=26
PLUGIN_KEY=local.cockpit
# From the script's own path: run piped or from another folder, $0 is not this file.
clone="$(cd "$(dirname "${BASH_SOURCE[0]:-}")/.." && pwd -P)"
bin="$HOME/.local/bin"
wrapper="$bin/cockpit"
plugin_dir="$HOME/Library/Application Support/cockpit/plugin"
path_before="$PATH"

say() { printf '%s\n' "$*"; }
stop() {
  printf 'cockpit install: %s\n' "$*" >&2
  exit 1
}

# Orca's CLI as cockpit runs it: without an Orca terminal's session variables (ORCA_*), which
# could point it at a paired remote Orca, but ORCA_USER_DATA_PATH, which names this Orca's profile.
orca_cli() {
  local drop=() v
  for v in $(compgen -e); do
    case "$v" in
    ORCA_USER_DATA_PATH) ;;
    ORCA_*) drop+=(-u "$v") ;;
    esac
  done
  env ${drop[@]+"${drop[@]}"} orca "$@"
}

[ "$(uname -s)" = Darwin ] || stop "cockpit runs only on macOS"
command -v git >/dev/null || stop "git is missing: install it with \`xcode-select --install\`, then run this again"
grep -q '^  "name": "cockpit",$' "$clone/package.json" 2>/dev/null ||
  stop "run this script from cockpit's clone (./scripts/install.sh there); $clone is not one"
# A linked worktree (an Orca workspace) can be deleted by Clean up, and the wrapper with it.
dirs="$(git -C "$clone" rev-parse --path-format=absolute --git-dir --git-common-dir 2>/dev/null)" ||
  stop "$clone is not a git clone: clone cockpit with git, then run this there"
[ "$(sed -n 1p <<<"$dirs")" = "$(sed -n 2p <<<"$dirs")" ] ||
  stop "$clone is a linked worktree, which can be deleted: run this in cockpit's main clone"
command -v gh >/dev/null || stop "the GitHub CLI is missing: install it from https://cli.github.com, then run this again"
command -v orca >/dev/null ||
  stop "the \`orca\` command is missing: install Orca (https://github.com/stablyai/orca) and its command line tool from Orca's settings, then run this again"
plugins="$(orca_cli plugin list --json 2>/dev/null)" || stop "Orca does not answer: start Orca, then run this again"

# A Node's version as one number, to compare (0 when it does not run).
node_version() {
  "$1" -p 'const [a, b, c] = process.versions.node.split(".").map(Number); a * 1e6 + b * 1e3 + c' 2>/dev/null || echo 0
}
node=""
if p="$(command -v node)" && [ "$(node_version "$p")" -ge $((MIN_NODE * 1000000)) ]; then
  node="$p"
else
  best=0
  for p in "${NVM_DIR:-$HOME/.nvm}"/versions/node/v*/bin/node; do
    [ -x "$p" ] || continue
    v="$(node_version "$p")"
    if [ "$v" -ge $((MIN_NODE * 1000000)) ] && [ "$v" -gt "$best" ]; then
      node="$p"
      best="$v"
    fi
  done
fi
[ -n "$node" ] ||
  stop "no Node $MIN_NODE or later on the PATH or in nvm: install one (\`nvm install $MIN_NODE\`, or https://nodejs.org), then run this again"
# The wrapper keeps the Node as found when it leads to the running binary (a plain install, or
# Homebrew's stable link, which outlives an upgrade, unlike its versioned Cellar path). Otherwise
# it is a version manager's shim (mise, asdf, nodenv, volta), which picks another Node from the
# folder cockpit is run in: the binary itself, then.
real="$("$node" -p process.execPath)"
[ "$("$node" -p 'require("fs").realpathSync(process.argv[1])' "$node")" = "$real" ] || node="$real"
case "$node$clone" in
*"'"*) stop "the path of Node or of this clone holds a single quote, which the wrapper cannot hold: move it" ;;
esac
say "Using Node $("$node" --version) at $node"

# That Node first on the PATH, for npm, pnpm and their scripts (npm starts through `env node`).
node_bin="$(dirname "$real")"
export PATH="$node_bin:$PATH"
# corepack downloads the pnpm package.json pins; asking first would wait on a prompt.
export COREPACK_ENABLE_DOWNLOAD_PROMPT=0
if ! command -v pnpm >/dev/null; then
  if command -v corepack >/dev/null; then
    say "Enabling pnpm with corepack: it writes pnpm and pnpx beside corepack, into $(dirname "$(command -v corepack)")"
    corepack enable pnpm
  else
    # Node 25 and later no longer ship corepack. npm puts it in its global bin folder.
    npm_bin="$("$node_bin/npm" prefix --global)/bin" || stop "npm does not run beside $real"
    export PATH="$PATH:$npm_bin"
    say "Installing corepack with npm, for pnpm: it writes corepack, pnpm, pnpx, yarn and yarnpkg into $npm_bin"
    if ! npm_out="$("$node_bin/npm" install --global corepack 2>&1)"; then
      case "$npm_out" in
      *EEXIST*) stop "npm stopped: one of those files is already in $npm_bin (EEXIST). Install pnpm yourself (https://pnpm.io/installation), then run this again" ;;
      *EACCES*) stop "npm may not write into $npm_bin (EACCES). Use a Node from nvm, or install pnpm yourself (https://pnpm.io/installation), then run this again" ;;
      *) stop "npm could not install corepack: $npm_out" ;;
      esac
    fi
  fi
fi

cd "$clone"
say "Installing and building in $clone"
# --frozen-lockfile: the lockfile stays as committed, so `cockpit update` finds no change of its own.
pnpm install --frozen-lockfile
pnpm build

want="#!/bin/sh
# Written by $clone/scripts/install.sh: this clone's cockpit, on Node $MIN_NODE or later.
exec '$node' '$clone/dist/cli.js' \"\$@\""
mkdir -p "$bin"
if [ -f "$wrapper" ] && [ ! -L "$wrapper" ] && [ "$(cat "$wrapper")" = "$want" ]; then
  say "The wrapper $wrapper is already this one"
else
  if [ -e "$wrapper" ] || [ -L "$wrapper" ]; then
    backup="$wrapper.backup-$(date +%Y%m%d-%H%M%S)"
    cp -P "$wrapper" "$backup"
    say "Kept the wrapper that was there as $backup"
  fi
  printf '%s\n' "$want" >"$wrapper.new.$$"
  chmod 755 "$wrapper.new.$$"
  mv -f "$wrapper.new.$$" "$wrapper"
  say "Wrote the wrapper $wrapper"
fi
"$wrapper" --help >/dev/null || stop "the wrapper does not run: $wrapper"

pnpm plugin:copy
set +e
if grep -q "\"pluginKey\": *\"$PLUGIN_KEY\"" <<<"$plugins"; then
  orca_cli plugin update "$PLUGIN_KEY"
else
  orca_cli plugin install "$plugin_dir"
fi
code=$?
set -e
case "$code" in
0) next="Installed. Next: cockpit setup status" ;;
3) next="Orca waits for your approval: read what it says above, run its --approve command yourself (never your agent), then: cockpit setup status" ;;
*) stop "Orca did not take the plugin (exit $code): see what it says above" ;;
esac

case ":$path_before:" in
*":$bin:"*) ;;
*)
  say ""
  say "$bin is not on your PATH. Add it in your login shell's profile, whose PATH Orca's plugins"
  say "also get (for zsh: echo 'export PATH=\"\$HOME/.local/bin:\$PATH\"' >> ~/.zprofile), then"
  say "open a new terminal and restart Orca."
  ;;
esac
say ""
say "$next"
