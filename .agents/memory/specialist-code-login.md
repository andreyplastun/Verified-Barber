---
name: Specialist code login
description: Rules for the WhatsApp-code login that replaced email signup (who gets in, how new numbers become profiles, admin fallback).
---
- /login is the only entry for specialists; every number gets a code. Unknown numbers get a short-lived signed ticket that only allows "find yourself" (claim) or creating a profile.
- Admin-bound numbers (login_phones) map a number to an EXISTING account, including old @who.kz accounts; they never go through claim binding, which rejects @who.kz.
- The owner's number is bound to the admin account at startup only if exactly one admin exists.
- /admin is a hidden email/password fallback; never link to it.
- Clients no longer sign up; existing client accounts are kept.
**Why:** the user approved this design; who.kz accounts and the admin must log in by code without re-verifying through Supabase Auth phone.
**How to apply:** any new auth path must keep the "mapped" session exception limited to admin-bound numbers.
