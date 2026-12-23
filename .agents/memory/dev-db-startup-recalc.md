---
name: Rating verification
description: Isolating rating tests and avoiding false Supabase deltas.
---
Verify the database target before startup and set any synthetic rating fixtures after startup in an isolated DB. Do not assume all rating columns are rewritten as in older releases.

For comparisons via Supabase REST, request real-valued ratings and weights as `::float8` before restoring them to local `real` columns.
**Why:** PostgREST returned only six significant digits for real values. Re-importing those as-is incorrectly made unchanged ratings appear different.
**How to apply:** Compare stored precision separately from rounding for display, and never treat a dry run as a deployed backfill.
