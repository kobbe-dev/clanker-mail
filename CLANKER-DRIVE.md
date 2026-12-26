# Clanker Drive

Shared files for this project that live in Clanker Drive, not in git. They are in the owner's Personal Drive (`personal`), so you need access to it. Paths start at the drive's root.

## Files and folders

- `brand-shared/`: the logos, icons and typed faces of every Clanker product, with the rules for using them in `brand-shared/README.md`.

## Access

With sync, open the files under the folder that `clanker-drive where --drive personal` prints. Without sync, use the logged-in CLI:

- `clanker-drive --drive personal ls brand-shared/`
- `clanker-drive --drive personal read brand-shared/README.md`

Connected MCP clients can use `drive_sh` and `drive_read`.
