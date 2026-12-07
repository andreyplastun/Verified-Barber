---
name: WA "new client" definition and quiet hours
description: Who counts as a new client for priority WhatsApp sends, and the single 21:45 cutoff.
---
"New client" = first visit to THIS master (per-specialist), even if the person is a long-time salon/Rateus client. User confirmed on 2026-12-07 after a complaint about a repeat salon client marked new.
**Why:** the user chose "Впервые у мастера" over "впервые в салоне".
**How to apply:** don't switch new-client detection to salon-wide. All primary sends, including priority new-client ones, stop at 21:45 Almaty (a 23:58 exception caused 22:00 sends and was removed).
Also: dev and prod specialist ids differ — never name a master from a dev-DB id when talking about prod rows.
