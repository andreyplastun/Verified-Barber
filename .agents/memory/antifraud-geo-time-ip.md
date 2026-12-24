---
name: Anti-fraud geo/time/IP philosophy
description: Why review-weight penalties for late reviews and shared IPs were removed, and why geo is bonus-only.
---

# Anti-fraud: geo is a bonus, time/IP penalties removed (decided 2026-06-16)

## Scoped exception agreed 2026-09-26: new manual visits
The user approved a separate, time-anchored presence checkpoint for new manual visits outside the existing Altegio flow. Explicit client Yes is required for review access; absent response expires without review solicitation. Browser geo at this checkpoint raises internal visit trust from 0.6 to 1.0, while denied/unavailable geo still permits a review after Yes. Both branches must have identical review text/UI and must not expose trust results.

**Why:** the user prefers missing a review over requesting one for a visit that may never have happened. A master's unpredictable completion action must not determine the checkpoint time or bypass it. This is distinct from penalizing someone for writing a review late.

**How to apply:** use expected service end for the checkpoint, keep the existing Altegio flow and historical bookings unchanged, and keep GPS explicitly a spoofable supporting signal rather than proof. Do not revive QR/check-in or background web tracking proposals; they were rejected for this flow.

For browser-location support, never infer “client was far away” from the lower trust weight alone. Retain bounded private diagnostic categories, not raw coordinates, and distinguish client-reported browser outcomes from server-validated eligibility.

**Why:** A Safari test produced 0.6 without a visible permission prompt; the old flow discarded both browser errors and the attempt after confirmation, making retrospective diagnosis impossible. A browser can reuse permission or denial without prompting; an awaited request alone does not prove the cause.

**How to apply:** Report what is verified and what remains unknown. WebKit tests with simulated geolocation validate application behavior, not the native permission sheet on the user's actual Safari device.

**Rule:** Review-weight signals must penalize *fraud*, not *normal honest-but-busy client behavior*.

## Time penalty — REMOVED
A late review is NOT a fraud signal. Penalizing reviews submitted long after the visit:
- Hurts busy real clients who answer late.
- Contradicts our own flow: we send the followup WhatsApp ~24h after the visit, so we deliberately cause "late" reviews and would then penalize them.
- Industry norm: Yandex invites reviews ~2 days after a visit. Late = normal.
**Why:** timing of the response does not distinguish a fraudster from a real person. Only an extreme horizon ("client already forgot the visit", weeks) could matter — and even that is marginal.

## IP penalty — REMOVED (kept only as a logged signal)
**Why:** IPs are shared — salon WiFi puts all clients on one IP, and KZ mobile CGNAT hides thousands of subscribers behind one IP. An IP-burst rule produces heavy false positives. The actual single-person spam hole is already fully closed by the phone-based repeat rule. IP adds near-zero marginal protection at high false-positive cost. IP is still stored in `review_geodata.ipAddress` for manual monitoring, but never changes weight.

## Geo — BONUS only, never a penalty
**Why:** legit clients usually review later from home → they are physically *far* from the salon at review time, or deny GPS. So distance-at-review-time cannot be a penalty without punishing honest people. A web app cannot know where someone was during the visit (no background location history like 2GIS/Google have); it only gets a single snapshot at the moment of an in-app action.
**How to apply:** confirmed on-site presence (≤200m at review time) → small boost (`geo_weight = 1.05`); everything else (far / no GPS / no permission) → neutral `1.0`. A >1.0 weight is safe because the rating is a normalized weighted average and already uses 1.05 for paid visits.
**Future option (not built):** to make geo a *real* presence proof (2GIS-style), capture location during an on-site action — QR code at the salon / check-in — not at the later review. User chose plain bonus for now.

## What still defends against fraud
`repeat_weight` (phone dedup), `new_weight` (unique clients/7d), `text_weight` (similarity), Altegio visits weight 1.0, visit/payment trust weight. These key off the visit fact, not honest client behavior.


**Repeat review policy:** align requests and rating eligibility for each client–specialist pair: 90 days for Altegio, 180 for manual visits.
**Why:** The owner wants repeat clients to contribute to the most recent 50, rather than spending scarce WhatsApp sends on reviews automatically assigned zero weight.
**How to apply:** Keep the unanswered-invitation rules separate. Do not give repeat reviews a special ranking boost or bypass other fraud checks.
