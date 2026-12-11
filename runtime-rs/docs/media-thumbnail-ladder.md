# Managed artwork thumbnails

The workspace media endpoint accepts `/api/workspace/media/{alias}/derivative?tier=256`
or `tier=560`. These tiers cap the longest oriented edge and do not upscale.
They return WebP without changing the original, its hash, or the artwork record.
The existing derivative width and JSON endpoints keep their previous behavior.

The save receipt does not wait for encoding. A bounded background worker
prewarms a saved image if a slot is available; a cold GET backfills the
requested tier on demand. Cached files stream through the same single-range
reader as workspace video. Conditional requests support ETag and version-bound
private caching, and reads without a version are revalidated.

The cache is disposable. Deleting the last live work referencing a digest
removes both cache files; another live work sharing the digest retains them.
Restoring a work can regenerate its derivatives; the original stays in trash
until the existing retention/purge rules remove it.

Gallery cards use 256/560-pixel bounded previews, not full-resolution downloads
or Base64 on the desktop path. Unsupported or old runtimes keep the bounded
legacy derivative where available; the original remains accessible in the viewer.
The gallery and showcase use measured virtual rows. Static showcase sources
with older gateways keep their packaged thumbnail instead of decoding a full
original as a list fallback.

Catalog and workspace databases use WAL; the read paths use NORMAL and their
platform-specific mmap policies. Existing FULL barriers for recoverable
catalog publication and durable workspace operations are preserved. The catalog
has additive character/time indexes; existing artwork time/favorite/facet
indexes are maintained without a data migration.

A 50,000-row synthetic SQLite check (character-filtered newest list, 48
results, median of 200 hot runs) changed from 0.769 ms to 0.023 ms with the
new index, with identical rows and ordering. This measures the query in
isolation, not a claim about whole-page or GPU performance.
