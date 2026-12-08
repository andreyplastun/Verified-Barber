---
name: Booking-only salon link
description: Masters whose salon lacks our Altegio app can enable in-app booking via the salon's public link; kept separate from the Altegio connection.
---
Salon-link binding (booking_location_id/booking_staff_id) must never set altegio_* fields or "connected" status. It only powers the in-app booking button; no sync, no reviews.
**Why:** the user wants booking without salon approval; touching altegio_* would change dashboard flows, penalties and webhook matching.
**How to apply:** the master picks himself (name match only ranks, never auto-binds); admins review bindings in the specialists tab. Public Altegio data has no phones, so identity can't be proven.
