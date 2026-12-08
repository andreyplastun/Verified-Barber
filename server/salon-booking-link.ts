import type { Express, Request, Response } from "express";
import { z } from "zod";
import { sql } from "drizzle-orm";
import { db } from "./db";
import { storage } from "./storage";
import { fetchBookableStaff, resolveBookform } from "./altegio";
import { firstNamesMatch } from "./name-match";

/**
 * "Online booking by salon link": a master whose salon did not install our
 * Altegio app pastes the salon's public booking link and picks himself from the
 * salon's masters. Stored separately from the Altegio connection
 * (booking_location_id / booking_staff_id) — it only powers the in-app booking
 * button; no sync, no reviews, nothing else changes for the master.
 */

const NOT_BOOKABLE = "Попросите администратора салона включить вам онлайн-запись";

async function specialistOf(req: Request, res: Response): Promise<number | null> {
  const userId = req.headers["x-user-id"] as string;
  const user = userId ? await storage.getUser(userId) : null;
  if (!user || user.role !== "specialist" || !user.specialistId) {
    res.status(403).json({ message: "Войдите как специалист" });
    return null;
  }
  return user.specialistId;
}

/** Location id from a public Altegio link (n<bookform>, company/<id>, b<id>) or a bare number. */
async function locationFromLink(link: string): Promise<{ locationId: number; lockedStaffId: number | null } | null> {
  const s = link.trim();
  const company = s.match(/(?:company|companies)\/(\d{3,})/i) || s.match(/b(\d{3,})\.alteg\.io/i);
  // "?o=m<staffId>" in a salon link preselects a master.
  const preset = s.match(/[?&]o=m(\d+)/i);
  if (company) return { locationId: Number(company[1]), lockedStaffId: preset ? Number(preset[1]) : null };
  const form = s.match(/n(\d{3,})\.alteg\.io/i) || s.match(/^(\d{3,})$/);
  if (!form) return null;
  const resolved = await resolveBookform(Number(form[1]));
  if (resolved) return { locationId: resolved.companyId, lockedStaffId: resolved.staffId };
  return /^\d+$/.test(s) ? { locationId: Number(s), lockedStaffId: null } : null;
}

export function registerSalonBookingLinkRoutes(app: Express) {
  app.post("/api/specialist/booking-link/candidates", async (req, res) => {
    const sid = await specialistOf(req, res);
    if (!sid) return;
    const link = z.string().trim().min(3).max(300).safeParse(req.body?.link);
    if (!link.success) return res.status(400).json({ message: "Вставьте ссылку на онлайн-запись салона" });
    if (!/alteg\.io|^\d+$/i.test(link.data)) {
      return res.status(400).json({ message: "Сейчас поддерживаются только ссылки Altegio (…alteg.io)" });
    }
    const loc = await locationFromLink(link.data);
    if (!loc) return res.status(400).json({ message: "Не удалось определить салон по ссылке. Проверьте ссылку" });
    let staff;
    try { staff = await fetchBookableStaff(loc.locationId); }
    catch { return res.status(400).json({ message: "Не удалось открыть онлайн-запись салона по этой ссылке" }); }
    if (!staff.length) return res.status(400).json({ message: "В салоне нет мастеров для онлайн-записи" });

    const specialist: any = await storage.getSpecialist(sid);
    const masters = staff
      .map((m) => ({ ...m, match: loc.lockedStaffId ? m.id === loc.lockedStaffId : firstNamesMatch(specialist?.name, m.name) }))
      .sort((a, b) => Number(b.match) - Number(a.match) || Number(b.bookable) - Number(a.bookable));
    const matches = masters.filter((m) => m.match).length;
    res.json({ locationId: loc.locationId, masters, single: matches === 1 });
  });

  app.post("/api/specialist/booking-link", async (req, res) => {
    const sid = await specialistOf(req, res);
    if (!sid) return;
    const body = z.object({ locationId: z.number().int().positive(), staffId: z.number().int().positive() }).safeParse(req.body);
    if (!body.success) return res.status(400).json({ message: "Выберите себя из списка" });
    const { locationId, staffId } = body.data;
    let staff;
    try { staff = await fetchBookableStaff(locationId); }
    catch { return res.status(502).json({ message: "Altegio не отвечает, попробуйте позже" }); }
    const master = staff.find((m) => m.id === staffId);
    if (!master) return res.status(400).json({ message: "Мастер не найден в салоне" });
    if (!master.bookable) return res.status(400).json({ message: NOT_BOOKABLE });
    await db.execute(sql`
      UPDATE specialists SET booking_location_id=${locationId}, booking_staff_id=${staffId},
        booking_staff_name=${master.name}, booking_linked_at=now()
      WHERE id=${sid}`);
    console.log(`[BOOKING_LINK] specialist=${sid} location=${locationId} staff=${staffId} name="${master.name}"`);
    res.json({ ok: true, master });
  });

  app.delete("/api/specialist/booking-link", async (req, res) => {
    const sid = await specialistOf(req, res);
    if (!sid) return;
    await db.execute(sql`
      UPDATE specialists SET booking_location_id=NULL, booking_staff_id=NULL, booking_staff_name=NULL, booking_linked_at=NULL
      WHERE id=${sid}`);
    console.log(`[BOOKING_LINK] specialist=${sid} unlinked`);
    res.json({ ok: true });
  });

  app.get("/api/admin/booking-links", async (req, res) => {
    const userId = req.headers["x-user-id"] as string;
    const user = userId ? await storage.getUser(userId) : null;
    if (!user || user.role !== "admin") return res.status(403).json({ message: "Forbidden" });
    const r = await db.execute(sql`
      SELECT id, name, booking_location_id, booking_staff_id, booking_staff_name, booking_linked_at
      FROM specialists WHERE booking_staff_id IS NOT NULL ORDER BY booking_linked_at DESC NULLS LAST`);
    res.json((r as any).rows.map((x: any) => ({
      specialistId: x.id, specialistName: x.name, locationId: x.booking_location_id,
      staffId: x.booking_staff_id, staffName: x.booking_staff_name, linkedAt: x.booking_linked_at,
    })));
  });
}
