import type { Express, Request } from "express";
import { z } from "zod";
import { and, eq, gte, sql } from "drizzle-orm";
import { db } from "./db";
import { storage } from "./storage";
import { bookingIntents, bookings } from "@shared/schema";
import {
  createAltegioRecord, fetchBookableDates, fetchBookableServices, fetchBookableTimes,
  isAltegioBranchConnected,
} from "./altegio";
import { isValidKzPhone, normalizePhone } from "./client-identity";
import { isOwnPhoneBooking, OWN_PHONE_BOOKING_MESSAGE } from "./own-phone-booking";
import { enrollManualPresence } from "./manual-presence-store";
import { manualPresenceSchedule } from "./manual-presence-policy";

/**
 * Client self-booking through Rateus for specialists mapped to Altegio.
 * The record is always created in Altegio with the partner token (book_record).
 * - Branch connected (our user token reads its records): booking is stored as an
 *   Altegio booking; the periodic sync completes it on attendance → review link.
 * - Not connected: manual presence flow (client confirmation, geo checkpoint,
 *   delayed review request), because we will never see attendance.
 */

async function bookableSpecialist(id: number) {
  const s: any = await storage.getSpecialist(id);
  if (!s?.altegioCompanyId || !s?.altegioStaffId) return null;
  return { specialist: s, locationId: Number(s.altegioCompanyId), staffId: Number(s.altegioStaffId) };
}

function clientIp(req: Request): string {
  return String(req.headers["x-forwarded-for"] || "").split(",")[0].trim() || req.socket.remoteAddress || "";
}

const dateRe = /^\d{4}-\d{2}-\d{2}$/;
const bookSchema = z.object({
  serviceId: z.number().int().positive(),
  datetime: z.string().min(10).max(40),
  name: z.string().trim().min(1).max(80),
  phone: z.string().min(5).max(30),
  waConsent: z.literal(true),
});

export function registerClientBookingRoutes(app: Express) {
  app.get("/api/specialists/:id/online-booking", async (req, res) => {
    try {
      const b = await bookableSpecialist(Number(req.params.id));
      if (!b) return res.json({ available: false, services: [] });
      const services = await fetchBookableServices(b.locationId, b.staffId);
      res.json({ available: services.length > 0, services });
    } catch (e: any) {
      console.warn(`[CLIENT_BOOKING] services unavailable specialist=${req.params.id}: ${e.message}`);
      res.json({ available: false, services: [] });
    }
  });

  app.get("/api/specialists/:id/online-booking/dates", async (req, res) => {
    try {
      const b = await bookableSpecialist(Number(req.params.id));
      const serviceId = Number(req.query.serviceId);
      if (!b || !serviceId) return res.status(404).json({ message: "Онлайн-запись недоступна" });
      res.json({ dates: await fetchBookableDates(b.locationId, b.staffId, serviceId) });
    } catch (e: any) {
      res.status(502).json({ message: "Не удалось загрузить даты, попробуйте позже" });
    }
  });

  app.get("/api/specialists/:id/online-booking/times", async (req, res) => {
    try {
      const b = await bookableSpecialist(Number(req.params.id));
      const serviceId = Number(req.query.serviceId);
      const date = String(req.query.date || "");
      if (!b || !serviceId || !dateRe.test(date)) return res.status(404).json({ message: "Онлайн-запись недоступна" });
      res.json({ times: await fetchBookableTimes(b.locationId, b.staffId, serviceId, date) });
    } catch (e: any) {
      res.status(502).json({ message: "Не удалось загрузить время, попробуйте позже" });
    }
  });

  app.post("/api/specialists/:id/online-booking", async (req, res) => {
    // Never create real salon records from the dev/test environment.
    if (process.env.NODE_ENV !== "production") return res.status(503).json({ message: "Онлайн-запись отключена в тестовой среде" });
    const parsed = bookSchema.safeParse(req.body);
    if (!parsed.success) {
      const consentMissing = parsed.error.issues.some(i => i.path[0] === "waConsent");
      return res.status(400).json({
        message: consentMissing ? "Нужно согласие на сообщения в WhatsApp" : "Проверьте имя, телефон и время",
      });
    }
    const input = parsed.data;
    const specialistId = Number(req.params.id);
    const b = await bookableSpecialist(specialistId);
    if (!b) return res.status(404).json({ message: "Онлайн-запись недоступна" });

    const phone = normalizePhone(input.phone);
    if (!phone || !isValidKzPhone(phone)) return res.status(400).json({ message: "Укажите действующий номер WhatsApp" });
    if (isOwnPhoneBooking(phone, b.specialist)) return res.status(400).json({ message: OWN_PHONE_BOOKING_MESSAGE });
    const when = new Date(input.datetime);
    if (isNaN(when.getTime()) || when.getTime() < Date.now()) return res.status(400).json({ message: "Выберите время в будущем" });

    const ip = clientIp(req);
    const hourAgo = new Date(Date.now() - 3600000);
    const [byPhone] = await db.select({ n: sql<number>`count(*)::int` }).from(bookingIntents)
      .where(and(eq(bookingIntents.phone, phone), gte(bookingIntents.createdAt, hourAgo)));
    const [byIp] = ip ? await db.select({ n: sql<number>`count(*)::int` }).from(bookingIntents)
      .where(and(eq(bookingIntents.ip, ip), gte(bookingIntents.createdAt, hourAgo))) : [{ n: 0 }];
    if (byPhone.n >= 3 || byIp.n >= 10) return res.status(429).json({ message: "Слишком много записей. Попробуйте позже" });

    let services;
    try { services = await fetchBookableServices(b.locationId, b.staffId); }
    catch { return res.status(502).json({ message: "Онлайн-запись временно недоступна" }); }
    const service = services.find(s => s.id === input.serviceId);
    if (!service) return res.status(400).json({ message: "Услуга недоступна" });
    const durationMinutes = service.durationMinutes || 60;

    const connected = await isAltegioBranchConnected(b.locationId);
    if (!connected) {
      try { manualPresenceSchedule(when, durationMinutes, null); }
      catch (e: any) { return res.status(400).json({ message: e.message }); }
    }

    const [intent] = await db.insert(bookingIntents).values({
      specialistId, locationId: b.locationId, staffId: b.staffId, serviceId: service.id,
      serviceTitle: service.title, appointmentTime: when, customerName: input.name,
      phone, waConsentAt: new Date(), ip: ip || null,
    }).returning();

    let record: { recordId: number; recordHash: string };
    try {
      record = await createAltegioRecord({
        locationId: b.locationId, staffId: b.staffId, serviceId: service.id,
        datetime: input.datetime, phone, fullname: input.name,
      });
    } catch (e: any) {
      await db.update(bookingIntents).set({ status: "failed", error: String(e.message).slice(0, 300) })
        .where(eq(bookingIntents.id, intent.id));
      console.warn(`[CLIENT_BOOKING] book_record failed intent=${intent.id}: ${e.message}`);
      return res.status(409).json({ message: "Это время уже заняли или запись недоступна. Выберите другое время" });
    }

    try {
      let bookingId: number;
      if (connected) {
        const { booking } = await storage.createAltegioBooking({
          specialistId, customerName: input.name, customerPhone: phone, appointmentTime: when,
          altegioAppointmentId: record.recordId, altegioStaffId: b.staffId, altegioClientId: null,
          normalizedPhone: phone, status: "scheduled",
        });
        await db.update(bookings).set({ altegioRecordHash: record.recordHash }).where(eq(bookings.id, booking.id));
        bookingId = booking.id;
      } else {
        const booking = await storage.createBooking({
          specialistId, customerName: input.name, customerPhone: phone, appointmentTime: when,
          status: "scheduled", normalizedPhone: phone, isNewClient: false,
          bookingSource: "specialist_manual", invalidPhone: false, visitConfirmationEligible: true,
          manualPresenceVersion: 1, durationMinutes,
        } as any);
        await enrollManualPresence(booking.id);
        bookingId = booking.id;
      }
      await db.update(bookingIntents).set({
        status: "booked", branchConnected: connected, bookingId,
        altegioRecordId: record.recordId, altegioRecordHash: record.recordHash,
      }).where(eq(bookingIntents.id, intent.id));
      console.log(`[CLIENT_BOOKING] intent=${intent.id} specialist=${specialistId} record=${record.recordId} booking=${bookingId} connected=${connected}`);
      res.status(201).json({ ok: true, datetime: input.datetime, service: service.title });
    } catch (e: any) {
      // The Altegio record exists; keep id/hash so it can be cancelled or reconciled.
      await db.update(bookingIntents).set({
        status: "failed", error: `local: ${String(e.message).slice(0, 280)}`,
        altegioRecordId: record.recordId, altegioRecordHash: record.recordHash,
      }).where(eq(bookingIntents.id, intent.id));
      console.error(`[CLIENT_BOOKING] local booking failed intent=${intent.id} record=${record.recordId}: ${e.message}`);
      res.status(201).json({ ok: true, datetime: input.datetime, service: service.title });
    }
  });
}
