---

name: update-the-mac
description: Bring the owner's Mac up to date with cockpit's main branch after a merge (pull, install, build, copy and update the Orca plugin, check it runs). Use after a cockpit pull request is merged, or when asked to update cockpit on this Mac.
---

# Update cockpit on the Mac after a merge

`cockpit update` works in the owner's own clone, the one their `cockpit` command (`~/.local/bin/cockpit`) runs, never a review or worker workspace; run it from anywhere.

## 1. Look at the access the merge asks for

In a checkout of the merged main (a worker workspace will do), `pnpm build && orca plugin inspect dist/plugin`, and compare with what the plugin has now (`orca plugin list --json`). If it asks for anything new (a capability, a higher execution level, a new panel or command), say what is new: Orca will ask the owner to approve it in step 2, and that approval is theirs.

## 2. Update

```sh
cockpit update
```

It refuses unless the clone is on origin's default branch (`git -C <clone> switch main`, the clone being the folder above the `dist/cli.js` that `~/.local/bin/cockpit` names), then pulls a fast-forward, installs and builds under the wrapper's Node, copies the plugin and runs `orca plugin update local.cockpit`. It stops with nothing changed when the clone has changes of its own or the pull is refused: tell the owner, do not stash, reset or force. The store migrates by itself the next time it is opened.

It exits `3` when Orca needs a new approval: give its `--approve` command to the owner, with what is new from step 1; never run it. A first install (`scripts/install.sh`) is the owner's to approve too.

## 3. Check it runs

```sh
orca plugin list --json             # local.cockpit enabled, its worker running
orca plugin logs local.cockpit      # no new errors since the update
cockpit status                      # each source synced recently, no new error
```

If the merge changed `settings.json`'s keys, or the settings file has an error shown at the top of the panel, tell the owner what to change; do not edit their settings. After they change it: `orca plugin restart local.cockpit`.

Report what you ran, the commit `cockpit update` reported, and anything left for the owner (an approval, a setting).
