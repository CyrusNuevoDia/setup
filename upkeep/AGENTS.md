# Upkeep

Maintenance scripts for Cyrus's Mac. Two LaunchAgents in `~/Library/LaunchAgents` run them. The plists exist only on the Mac, not in this repo.

| LaunchAgent | Runs | When | Log |
| --- | --- | --- | --- |
| `com.cyrusnuevodia.weekly-upkeep` | `brew.sh`, `omz.sh`, `storage.ts --apply --days 14 --json` | Sundays at 9 a.m. | `~/Library/Logs/code-upkeep.log` |
| `com.cyrusnuevodia.agent-history-backup` | `history.ts backup` | When any volume mounts, and Saturday nights at midnight (Sunday 00:00) | `~/Library/Logs/agent-history.log` |

`README.md` covers the weekly scripts. The rest of this file covers `history.ts`.

## Where agent history lives

Claude Code, Codex, and Antigravity history is copied to `/Volumes/SilverDisk/Traces`, using the same paths as the home folder. For example, `~/.codex/sessions` is at `Traces/.codex/sessions`.

Codex and Claude sessions idle for 30 days or more may have been offloaded, so **SilverDisk can hold the only copy**. If a session is missing from the Mac, look in `Traces` before deciding it's gone. Never delete, move, or tidy anything in `Traces`, including `manifest.json` and `*.kept` files.

## Commands

Run these from the repo root with SilverDisk connected.

```bash
bun upkeep/history.ts backup                 # copy new and changed files
bun upkeep/history.ts offload                # preview what would leave the Mac
bun upkeep/history.ts offload --apply        # remove those local copies
bun upkeep/history.ts restore <session-id>   # bring a session back
```

- `backup` never deletes from either side. It's safe to run at any time, and the LaunchAgent runs it automatically.
- `offload` covers sessions idle for 30 days or more; change that with `--days`. It skips sessions that are open or can't be dated, and any whose copy on the volume doesn't match by checksum. Offloaded sessions can't be opened or resumed until restored. Nothing runs it automatically. Use `--apply` only when Cyrus asks for it.
- `restore` matches any part of a path, so use a full session ID to avoid restoring too much. It never overwrites a local file.

`--volume NAME` points any command at another mounted volume, which is how to test changes against a disk image.

## Behavior to preserve

- **Antigravity is never offloaded.** Forked conversations rely on their parents' transcripts.
- **Local deletions are never mirrored.** Claude Code deletes old transcripts itself, after `cleanupPeriodDays` (365).
- **A copy that lost content doesn't replace a fuller one.** Antigravity clears the oldest steps of chats over 25 MiB, so the earlier copy is kept as `<name>.<timestamp>.kept`.
- **Claude sessions are dated by message timestamps.** The desktop app refreshes transcript modification times daily, so those don't show real age.
- **Databases in use are copied with `VACUUM INTO`.** A plain file copy would miss changes still in the write-ahead log.
- **The volume must be a real mount.** Otherwise an unplugged disk would mean filling a folder on the boot volume.

## Troubleshooting

- **"SilverDisk isn't connected":** the volume must be mounted at exactly `/Volumes/SilverDisk`.
- **"Another history run is in progress":** the automatic backup is running. Wait for it to finish.
- **Did the last backup work?** Check the end of the log. Files that failed are listed as `problem:`.
- **Run the automatic job now:** `launchctl kickstart gui/$(id -u)/com.cyrusnuevodia.agent-history-backup`
