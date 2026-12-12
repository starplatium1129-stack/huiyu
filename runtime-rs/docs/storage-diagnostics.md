# Workspace storage and diagnostics

The control panel calls the local workspace API. Space totals and largest
entries cover the active workspace plus its configured read-only model and
runtime roots. Paths in the interactive list are relative to labeled roots. Symbolic links, reparse points, and shared hard links are not
eligible for deletion. Model duplicates are informational and never deleted
by a cleanup request. Hash reads and directory walks have explicit bounds.

A dry run never changes the filesystem. The server pins file identity,
version and eligibility for a five-minute, single-use plan. Applying a plan
requires the same workspace, principal and epoch, an explicit confirmation,
and individual candidate IDs. Changed, protected, or missing files are not
removed. The original file of a conversion is not deleted if encoding,
pixel verification, or durable publication fails.

PNG conversion is lossless and opt-in. Only aged, single-reference,
unfavorited PNGs without a versioned receipt, extra metadata, palette,
animation or unsupported precision appear in the plan. The app preserves
the recipe, assigns a new verified WebP alias and only then removes the old
object. The original SHA and its aliases remain untouched for protected items.

The diagnostic ZIP contains a single bounded manifest: OS and architecture,
GPU memory capacities, enablement flags, and allowlisted recent error
categories. It contains no chat, raw log lines, credentials, account details,
or real paths. Downloading does not upload or send anything.
