# Weekly upkeep

The local LaunchAgent runs these scripts every Sunday at 9 a.m. and appends output to `~/Library/Logs/code-upkeep.log`. A run missed while the Mac sleeps starts after it wakes. Each script runs even if an earlier one fails. Homebrew upgrades can require interactive authentication or app closure, so inspect the log if an upgrade fails.

- `brew.sh` updates Homebrew, upgrades formulae and casks including auto-updating casks, and cleans up.
- `omz.sh` runs the Oh My Zsh unattended updater.
- `storage.ts --apply --days 14 --json` removes eligible stale project artifacts from Code and from Archive when it is mounted.

Preview storage cleanup with `bun upkeep/storage.ts --dry-run`. The script checks project manifests, Git, timestamps, and open files. Use `--days` to change the cutoff, `--workers` to tune parallelism, or `--json` for a machine-readable report. Pass `--apply` to remove eligible artifacts, and repeat `--only` with absolute paths to restrict removal. Whole worktrees are outside the script's scope. Allocated space can differ from what APFS reclaims.

# Agent history

`history.ts` backs up Claude Code, Codex, and Antigravity history to SilverDisk, and moves old sessions off the Mac on request. See [AGENTS.md](AGENTS.md).
