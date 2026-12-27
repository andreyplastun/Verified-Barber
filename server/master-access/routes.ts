import type { Express, Request, Response } from "express";
import { z } from "zod";
import { randomUUID } from "node:crypto";
import { AccessError, MasterAccess, SPECIALIST_CITIES } from "./service";
import { categoryLabels } from "../../shared/schema";
const request = z.object({
  lang: z.enum(["kk","kz","ru"]).optional(),
  purpose: z.enum(["claim", "login"]),
  phone: z.string().min(1).max(50),
  specialistId: z.number().int().positive().max(2147483647).optional(),
  anonId: z.string().min(1).max(64).optional(),
  attribution: z
    .object({
      source: z.string().max(200).optional(),
      medium: z.string().max(200).optional(),
      campaign: z.string().max(200).optional(),
      content: z.string().max(200).optional(),
    })
    .optional(),
  placement: z.string().max(20).optional(),
});
const verify = z.object({
  purpose: z.enum(["claim", "login"]),
  challengeId: z.string().uuid(),
  code: z.string().regex(/^\d{4}$/),
});
const ticket = z.string().min(10).max(400);
const anonId = z.string().min(1).max(64);
const search = z.object({
  ticket,
  q: z.string().max(60).default(""),
  prefer: z.number().int().positive().max(2147483647).optional(),
});
const thisIsMe = z.object({
  ticket,
  specialistId: z.number().int().positive().max(2147483647),
  anonId,
});
const utmField = z.string().max(200).optional();
const createProfile = z.object({
  ticket,
  anonId,
  name: z.string().trim().min(2, "Введите имя").max(80),
  city: z.enum(SPECIALIST_CITIES),
  category: z.string().refine((c) => c in categoryLabels, "Выберите сферу"),
  attribution: z
    .object({
      source: utmField,
      medium: utmField,
      campaign: utmField,
      content: utmField,
    })
    .optional(),
  referredBy: z.number().int().positive().max(2147483647).optional(),
});
export function masterAccessRoutes(app: Express, service: MasterAccess) {
  const route =
    (fn: (r: Request) => Promise<unknown>) =>
    async (req: Request, res: Response) => {
      res.set("Cache-Control", "no-store");
      try {
        res.json(await fn(req));
      } catch (e) {
        res
          .status(
            e instanceof AccessError
              ? e.status
              : e instanceof z.ZodError
                ? 400
                : 503,
          )
          .json({
            message:
              e instanceof AccessError
                ? e.message
                : e instanceof z.ZodError
                  ? "Проверьте номер и код из 4 цифр."
                  : "Не удалось завершить запрос. Попробуйте позже или обратитесь в поддержку.",
          });
      }
    };
  app.post(
    "/api/master-access/request",
    route((r) => {
      const v = request.parse(r.body);
      if (v.purpose === "claim" && !v.specialistId)
        throw new AccessError(400, "Не выбран профиль");
      return service.request(
        v.purpose,
        v.phone,
        v.specialistId ?? 0,
        v.anonId ?? randomUUID(),
        r.ip ?? "unknown",
        { utm: v.attribution ?? {}, placement: v.placement },
        v.lang,
      );
    }),
  );
  app.post(
    "/api/master-access/verify",
    route((r) => {
      const v = verify.parse(r.body);
      return service.verify(v.purpose, v.challengeId, v.code);
    }),
  );
  app.post(
    "/api/master-access/unowned",
    route(async (r) => {
      const v = search.parse(r.body);
      return { profiles: await service.unowned(v.ticket, v.q, v.prefer ?? 0) };
    }),
  );
  app.post(
    "/api/master-access/this-is-me",
    route((r) => {
      const v = thisIsMe.parse(r.body);
      return service.thisIsMe(v.ticket, v.specialistId, v.anonId);
    }),
  );
  app.post(
    "/api/master-access/create-profile",
    route((r) => {
      const v = createProfile.safeParse(r.body);
      if (!v.success)
        throw new AccessError(
          400,
          v.error.issues[0]?.path[0] === "name"
            ? "Введите имя (от 2 символов)."
            : "Проверьте имя, город и сферу.",
        );
      return service.createProfile(v.data.ticket, v.data, r.ip ?? "unknown");
    }),
  );
}
/** Admin-only: bind or clear the WhatsApp number an existing specialist account signs in with. */
export function masterLoginPhoneAdminRoutes(
  app: Express,
  service: MasterAccess,
  isAdmin: (userId: string) => Promise<boolean>,
) {
  const guard =
    (fn: (r: Request, admin: string) => Promise<unknown>) =>
    async (req: Request, res: Response) => {
      res.set("Cache-Control", "no-store");
      const uid = req.headers["x-user-id"];
      if (typeof uid !== "string" || !(await isAdmin(uid).catch(() => false)))
        return void res.status(403).json({ message: "Forbidden" });
      try {
        res.json(await fn(req, uid));
      } catch (e) {
        res.status(e instanceof AccessError ? e.status : 503).json({
          message:
            e instanceof AccessError ? e.message : "Не удалось сохранить номер",
        });
      }
    };
  app.get(
    "/api/admin/specialists/:id/login-phone",
    guard((r) => service.loginPhone(Number(r.params.id))),
  );
  app.put(
    "/api/admin/specialists/:id/login-phone",
    guard((r, admin) => {
      const phone = r.body?.phone;
      if (phone !== null && (typeof phone !== "string" || phone.length > 50))
        throw new AccessError(400, "Введите номер");
      return service.setLoginPhone(
        Number(r.params.id),
        phone === null || !phone.trim() ? null : phone,
        admin,
      );
    }),
  );
}
