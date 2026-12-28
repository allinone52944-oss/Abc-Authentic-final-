# ABC upstream deployment

Run build_ranges.py on the immutable export, then run
`python build_family.py EXPORT_DIR ranges.json` before installing the directory as
`functions/api/_abcRanges.json`. The family builder checks every source digest
and row count. Keep the generated JSON, seek dictionaries and export private.
Upload the dictionary file to the private bucket key named in the directory.
Only the authenticated function should access these files.

Copy functions/api/search.js to the same path in the Pages project. Copy
engines/abc-engine/family.mjs from All In One to the Pages project root as
family.mjs. Keep this module outside the public build directory. Apply
family-ui.patch, family-timing.patch family-visible.patch family-compact.patch and then family-latency.patch to the original server-search
React source if not already applied. Build with npm run build and deploy the
Pages project including functions. Run the Node tests with the backend
dependencies installed.

The run directory maps row offsets to anonymous groups within each shard.
Explicit house matches may cross groups, so those still use the broader
lookup. Missing run metadata falls back to the previous lookup.

## Bounded first read
Run python build_first.py EXPORT_DIR PRIVATE_DIR PATH_TO_RANGES_JSON after
generating the ranges. Upload PRIVATE_DIR/first.bin to the same private bucket
using the key in PRIVATE_DIR/_abcFirst.json. Copy _abcFirst.json next to
functions/api/search.js outside dist. Deploy Pages before the gateway.
Do not publish generated files or remove objects used by older deployments.
The signed smallPage request reads at most 3072 rows. If fewer than 30
preferred results match and the area continues, needsStream requests an
authoritative scan from row zero. No search response is cached.
