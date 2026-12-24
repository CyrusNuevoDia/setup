# Weekly upkeep

The local LaunchAgent runs these scripts every Sunday at 9 a.m. and appends output to `~/Library/Logs/code-upkeep.log`. A run missed while the Mac sleeps starts after it wakes. Each script runs even if an earlier one fails. Homebrew upgrades can require interactive authentication or app closure, so inspect the log if an upgrade fails.

- `brew.sh` updates Homebrew, upgrades formulae and casks including auto-updating casks, and cleans up.
- `omz.sh` runs the Oh My Zsh unattended updater.
- `storage.ts --apply --days 14 --json` removes eligible stale project artifacts from Code and from Archive when it is mounted.

Preview storage cleanup with `bun upkeep/storage.ts --dry-run`. The script checks project manifests, Git, timestamps, and open files. Use `--days` to change the cutoff, `--workers` to tune parallelism, or `--json` for a machine-readable report. Pass `--apply` to remove eligible artifacts, and repeat `--only` with absolute paths to restrict removal. Whole worktrees are outside the script's scope. Allocated space can differ from what APFS reclaims.

# Agent history

`history.ts` copies Claude Code, Codex, and Antigravity history to `Traces` on the external volume SilverDisk. The `com.cyrusnuevodia.agent-history-backup` LaunchAgent runs `backup` whenever a volume mounts and daily at noon, does nothing if SilverDisk isn't connected, and logs to `~/Library/Logs/agent-history.log`.

- `bun upkeep/history.ts backup` copies new and changed files. It never deletes from either side, and keeps the earlier copy if a newer version has lost content.
- `bun upkeep/history.ts offload` previews removing local Codex and Claude sessions idle for 30 days or more. Add `--apply` to remove the ones whose checksums match the volume, or `--days` to change the cutoff. Offloaded sessions can't be opened or resumed until they are restored.
- `bun upkeep/history.ts restore <text>` copies back sessions whose path contains the text, such as a session ID. It never overwrites a local file.

Antigravity is copied but never offloaded, because forked conversations rely on their parents.
