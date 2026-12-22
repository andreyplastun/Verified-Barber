---
name: Raw SQL timestamps
description: Runtime type mismatch between pg and Drizzle for raw SQL.
---
Do not assume Date objects from Drizzle node-postgres raw SQL, including max(timestamp).
**Why:** Drizzle overrides the native pg timestamp parsers to return strings. A pg-only SQL check and Date-only fixtures both missed a production rendering failure.
**How to apply:** Normalize before using Date methods. Test text, Date and null, not just the declared generic type.
