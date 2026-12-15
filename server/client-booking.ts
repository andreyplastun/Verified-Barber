import type { Express, Request } from "express";
import { z } from "zod";
import { and, eq, notInArray } from "drizzle-orm";
import { db } from "./db";
import { storage } from "./storage";
import { bookings } from "@shared/schema";
import { createAltegioRecord, fetchBookableDates, fetchBookableServices, fetchBookableTimes } from "./altegio";
import { isValidKzPhone, normalizePhone } from "./client-identity";
import { isOwnPhoneBooking, OWN_PHONE_BOOKING_MESSAGE } from "./own-phone-booking";

/**
 * Public client self-booking through Rateus for specialists mapped to Altegio.
 * The booking row uses booking_source='rateus_client' (not specialist_manual, so
 * no manual presence flow), then the record is created in Altegio via the
 * partner token. No WhatsApp messages are sent here; for salon-link bookings the
 * visit-confirmation scan asks the client after the visit.
 */

const UNAVAILABLE = "Онлайн-запись к этому мастеру недоступна";

async function bookableSpecialist(id: number) {
  if (!Number.isInteger(id) || id <= 0) return null;
  const s: any = await storage.getSpecialist(id);
  if (s?.altegioCompanyId && s?.altegioStaffId) {
    return { specialist: s, locationId: Number(s.altegioCompanyId), staffId: Number(s.altegioStaffId), salonLink: false };
  }
  // Linked by salon booking link (salon without our Altegio app): booking only.
  if (s?.bookingLocationId && s?.bookingStaffId) {
    return { specialist: s, locationId: Number(s.bookingLocationId), staffId: Number(s.bookingStaffId), salonLink: true };
  }
  return null;
}

function clientIp(req: Request): string {
  return String(req.headers["x-forwarded-for"] || "").split(",")[0].trim() || req.socket.remoteAddress || "";
}

// Simple in-memory limiter for the POST: 5 attempts per IP per minute.
const postHits = new Map<string, number[]>();
function rateLimited(ip: string): boolean {
  const now = Date.now();
  const hits = (postHits.get(ip) || []).filter((t) => now - t < 60_000);
  hits.push(now);
  postHits.set(ip, hits);
  if (postHits.size > 10_000) postHits.clear();
  return hits.length > 5;
}

const bookSchema = z.object({
  serviceId: z.number().int().positive(),
  datetime: z.string().min(10).max(40),
  fullname: z.string().trim().min(1).max(80),
  phone: z.string().min(5).max(30),
  waConsent: z.literal(true),
});

export function registerClientBookingRoutes(app: Express) {
  app.get("/api/specialists/:id/online-booking/services", async (req, res) => {
    const b = await bookableSpecialist(Number(req.params.id));
    if (!b) return res.status(404).json({ available: false, message: UNAVAILABLE });
    try {
      res.json({ available: true, services: await fetchBookableServices(b.locationId, b.staffId) });
    } catch (e: any) {
      console.warn(`[CLIENT_BOOKING] services failed specialist=${req.params.id}: ${e.message}`);
      // 4xx: the master is closed for online booking in Altegio.
      if (e.status >= 400 && e.status < 500) return res.status(404).json({ available: false, message: "Мастер сейчас не принимает онлайн-запись" });
      res.status(502).json({ message: "Не удалось загрузить услуги, попробуйте позже" });
    }
  });

  app.get("/api/specialists/:id/online-booking/dates", async (req, res) => {
    const b = await bookableSpecialist(Number(req.params.id));
    const serviceId = Number(req.query.serviceId);
    if (!b) return res.status(404).json({ message: UNAVAILABLE });
    if (!serviceId) return res.status(400).json({ message: "Не выбрана услуга" });
    try {
      res.json({ dates: await fetchBookableDates(b.locationId, b.staffId, serviceId) });
    } catch {
      res.status(502).json({ message: "Не удалось загрузить даты, попробуйте позже" });
    }
  });

  app.get("/api/specialists/:id/online-booking/times", async (req, res) => {
    const b = await bookableSpecialist(Number(req.params.id));
    const serviceId = Number(req.query.serviceId);
    const date = String(req.query.date || "");
    if (!b) return res.status(404).json({ message: UNAVAILABLE });
    if (!serviceId || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return res.status(400).json({ message: "Не выбрана услуга или дата" });
    try {
      res.json({ times: await fetchBookableTimes(b.locationId, b.staffId, serviceId, date) });
    } catch {
      res.status(502).json({ message: "Не удалось загрузить время, попробуйте позже" });
    }
  });

  app.post("/api/specialists/:id/online-booking", async (req, res) => {
    // Never create real salon records from the dev/test environment.
    if (process.env.NODE_ENV !== "production") return res.status(503).json({ message: "Онлайн-запись отключена в тестовой среде" });
    if (rateLimited(clientIp(req))) return res.status(429).json({ message: "Слишком много попыток. Подождите минуту" });

    const parsed = bookSchema.safeParse(req.body);
    if (!parsed.success) {
      const noConsent = parsed.error.issues.some((i) => i.path[0] === "waConsent");
      return res.status(400).json({ message: noConsent ? "Нужно согласие на сообщения в WhatsApp" : "Проверьте имя, телефон и время" });
    }
    const input = parsed.data;
    const specialistId = Number(req.params.id);
    const b = await bookableSpecialist(specialistId);
    if (!b) return res.status(404).json({ message: UNAVAILABLE });

    const phone = normalizePhone(input.phone);
    if (!phone || !isValidKzPhone(phone)) return res.status(400).json({ message: "Укажите действующий номер WhatsApp" });
    if (isOwnPhoneBooking(phone, b.specialist)) return res.status(400).json({ message: OWN_PHONE_BOOKING_MESSAGE });
    const when = new Date(input.datetime);
    if (isNaN(when.getTime()) || when.getTime() < Date.now()) return res.status(400).json({ message: "Выберите время в будущем" });

    // Same phone + same master + same time = a duplicate tap, not a new visit.
    const [dup] = await db.select({ id: bookings.id }).from(bookings).where(and(
      eq(bookings.specialistId, specialistId),
      eq(bookings.normalizedPhone, phone),
      eq(bookings.appointmentTime, when),
      notInArray(bookings.status, ["cancelled"]),
    )).limit(1);
    if (dup) return res.status(409).json({ message: "Вы уже записаны к этому мастеру на это время" });

    const [booking] = await db.insert(bookings).values({
      specialistId, customerName: input.fullname, customerPhone: phone, normalizedPhone: phone,
      appointmentTime: when, status: "scheduled", bookingSource: "rateus_client",
      altegioStaffId: b.staffId, updatedFrom: "rateus", waConsentAt: new Date(),
      // Salon-link bookings never get a status back from Altegio, so after the
      // visit the client is asked in WhatsApp (same flow as manual bookings).
      visitConfirmationEligible: b.salonLink,
    }).returning();

    try {
      await createAltegioRecord({
        locationId: b.locationId, staffId: b.staffId, serviceId: input.serviceId,
        datetime: input.datetime, phone, fullname: input.fullname, bookingId: booking.id,
      });
    } catch (e: any) {
      // Do not leave a dangling booking: it never reached Altegio.
      await db.update(bookings)
        .set({ status: "cancelled", altegioSyncStatus: "failed", altegioSyncError: String(e.message).slice(0, 300) })
        .where(eq(bookings.id, booking.id));
      console.warn(`[CLIENT_BOOKING] book_record failed booking=${booking.id}: ${e.message}`);
      return res.status(409).json({ message: "Не удалось записаться: это время уже заняли или запись недоступна. Выберите другое время" });
    }

    console.log(`[CLIENT_BOOKING] booking=${booking.id} specialist=${specialistId} created in Altegio`);
    res.status(201).json({ ok: true, datetime: input.datetime, specialistName: b.specialist.name });
  });
}
