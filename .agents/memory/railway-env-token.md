---
name: Railway env & Altegio token
description: Prod Altegio import depends only on polling with Railway env tokens; Railway variable edits need an explicit Deploy.
---
Prod Altegio bookings arrive ONLY via records polling (webhooks have been rejected as signature_mismatch since 2026-06). Env tokens on Railway override app_config in DB.
Railway stages variable edits; nothing changes until the user clicks Deploy.
**Why:** on 2026-12-09 the user token was rotated; polling stopped for ~26h, and editing the Railway variable without Deploy did not help.
**How to apply:** if Altegio bookings stop, check ALTEGIO_RECORDS_CURSOR_* in app_config first; after any token change, tell the user to Deploy on Railway.
