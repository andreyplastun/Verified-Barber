import { cloud, isCloudPause, waProvider } from '../wa-cloud';
import { waLanguage } from '../wa-language';
import { wakeQueue } from "../queue-wake";
import {
  createHmac,
  randomInt,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { normalizeClaimPhone } from "../../shared/claim-phone";
import { LEGAL_DOCUMENT_VERSIONS, categoryLabels } from "../../shared/schema";
import type { Providers } from "./providers";
export class AccessError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}
const fail = (status: number, text: string): never => {
  throw new AccessError(status, text);
};
const owned = "У профиля уже есть владелец, свяжитесь с поддержкой";
const wrong = "Неверный или просроченный код. Запросите новый.";
export type Purpose = "claim" | "login";
export type LoginKind = "known" | "admin" | "new";
export const SPECIALIST_CITIES = ["Алматы", "Астана", "Караганда"] as const;
const bound = "Этот номер уже привязан к профилю. Войдите по номеру ещё раз.";
export class MasterAccess {
  constructor(
    private db: Pool,
    private adapter: Providers,
    private secret: string,
    private requestCreated?: (id: number) => Promise<void>,
  ) {}
  private hash(s: string) {
    if (!this.secret) throw Error("Missing OTP secret");
    return createHmac("sha256", this.secret)
      .update("master-access/v1:" + s)
      .digest("hex");
  }
  private async tx<T>(fn: (t: PoolClient) => Promise<T>) {
    const t = await this.db.connect();
    try {
      await t.query("BEGIN");
      const r = await fn(t);
      await t.query("COMMIT");
      wakeQueue();
      return r;
    } catch (e) {
      await t.query("ROLLBACK");
      throw e;
    } finally {
      t.release();
    }
  }
  private async event(
    t: Pick<Pool, "query">,
    e: string,
    sid: number | null,
    anon: string,
    meta = {},
  ) {
    await t.query(
      `INSERT INTO analytics_events(event_type,specialist_id,anon_id,source,metadata) VALUES($1,$2,$3,'master_access',$4)`,
      [e, sid, anon, JSON.stringify(meta)],
    );
  }
  private async target(
    t: PoolClient,
    phone: string,
  ): Promise<{
    sid: number;
    claim: Record<string, any> | null;
    userId?: string;
  } | null> {
    const bound = await t.query(
      `SELECT i.specialist_id FROM rateus_private.master_identity i JOIN specialists s ON s.id=i.specialist_id AND s.owner_user_id::text=i.user_id JOIN users u ON u.id::text=i.user_id AND u.specialist_id=s.id AND u.role='specialist' WHERE i.phone=$1`,
      [phone],
    );
    if (bound.rows.length)
      return { sid: bound.rows[0].specialist_id, claim: null };
    const existing = await this.adapter.existingOwner?.(t, phone);
    if (existing) return { ...existing, claim: null };
    const { rows } = await t.query(
      `SELECT m.* FROM rateus_private.master_claims m JOIN claim_requests c ON c.id=m.claim_id AND c.specialist_id=m.specialist_id JOIN specialists s ON s.id=c.specialist_id WHERE m.phone=$1 AND m.legacy AND m.bound_user IS NULL AND c.status='approved' AND c.token_used_at IS NULL AND s.owner_user_id IS NULL`,
      [phone],
    );
    return rows.length === 1
      ? { sid: rows[0].specialist_id, claim: rows[0] }
      : null;
  }
  private async free(t: PoolClient, sid: number, allowOwned = false) {
    const {
      rows: [s],
    } = await t.query(
      "SELECT id,name,owner_user_id FROM specialists WHERE id=$1 FOR UPDATE",
      [sid],
    );
    if (!s) fail(404, "Профиль не найден");
    if (s.owner_user_id && !allowOwned) fail(409, owned);
    return s;
  }
  private async checkNew(t: PoolClient, sid: number) {
    const s = await this.free(t, sid, true);
    if (s.owner_user_id) return String(s.owner_user_id);
    const { rows } = await t.query(
      `SELECT 1 FROM claim_requests WHERE specialist_id=$1 AND (status='pending' OR (status='approved' AND (token_used_at IS NOT NULL OR token_expires_at>now()))) LIMIT 1`,
      [sid],
    );
    if (rows.length)
      fail(409, "По профилю уже есть заявка. Обратитесь в поддержку.");
  }
  async request(
    purpose: Purpose,
    input: string,
    sid: number,
    anon: string,
    ip: string,
    meta: Record<string, unknown> = {},
    lang?: "kk"|"kz"|"ru",
  ) {
    const phone = normalizeClaimPhone(input);
    if (!phone)
      throw new AccessError(400, "Введите казахстанский мобильный номер");
    if(cloud.blocked()) throw new AccessError(503,"Отправка WhatsApp временно недоступна.");
    const id = randomUUID(),
      code = String(randomInt(1000, 10000)),
      ipKey = this.hash("ip:" + ip);
    const burst = await this.tx(async (t) => {
      await t.query("SELECT pg_advisory_xact_lock(602173144)"); // serialize reservations, not provider I/O
      const {
        rows: [n],
      } = await t.query(
        `SELECT count(*) FILTER(WHERE phone=$1)::int AS phone,count(*) FILTER(WHERE ip_hash=$2)::int AS ip,count(*)::int AS total, bool_or(phone=$1 AND created_at>now()-interval '60 seconds') AS recent FROM rateus_private.master_codes WHERE created_at>now()-interval '1 hour'`,
        [phone, ipKey],
      );
      if (n.recent || n.phone >= 5 || n.ip >= 30 || n.total >= 150)
        fail(
          429,
          "Слишком много запросов. Подождите перед повторной отправкой.",
        );
      if (purpose === "claim") {
        await this.checkNew(t, sid);
        await this.event(t, "claim_phone_submitted", sid, anon);
      } else {
        // Every number gets a code: new specialists sign in the same way.
        const mapped = await this.mappedLogin(t, phone);
        sid = mapped?.specialist_id ?? (await this.target(t, phone))?.sid ?? 0;
      }
      await t.query(
        `DELETE FROM rateus_private.master_codes WHERE created_at<now()-interval '2 days'`,
      );
      await t.query(
        `UPDATE rateus_private.master_codes SET state='replaced' WHERE phone=$1 AND purpose=$2 AND state IN ('sent','sending')`,
        [phone, purpose],
      );
      await t.query(
        `INSERT INTO rateus_private.master_codes(id,purpose,phone,specialist_id,anon_id,ip_hash,digest,state) VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
        [
          id,
          purpose,
          phone,
          sid,
          anon,
          ipKey,
          this.hash(id + ":" + code),
          "sending",
        ],
      );
      return true;
    });
    const sentEvent =
      purpose === "claim" ? "claim_code_sent" : "login_code_requested";
    if (burst) {
      let receipt;
      try {
        const name = waProvider()==='cloud' && sid && !lang
          ? (await this.db.query('SELECT name FROM specialists WHERE id=$1',[sid])).rows[0]?.name : '';
        receipt = await this.adapter.sendCode(phone, code, id, lang ? (lang==='ru'?'ru':'kk') : waLanguage(name||''));
      } catch (error) {
        await this.db.query(
          `UPDATE rateus_private.master_codes SET state='failed',charged=CASE WHEN $2 THEN false ELSE charged END WHERE id=$1`,
          [id,isCloudPause(error)],
        );
        await this.event(this.db, sentEvent, sid || null, anon, {
          ...meta,
          result: "failed",
        });
        throw new AccessError(
          503,
          "WhatsApp не подтвердил отправку. Попробуйте ещё раз через минуту.",
        );
      }
      await this.db.query(
        `UPDATE rateus_private.master_codes SET state='sent' WHERE id=$1 AND state='sending'`,
        [id],
      );
      await this.event(this.db, sentEvent, sid || null, anon, {
        ...meta,
        result: "accepted",
        providerId: receipt.id,
        httpStatus: receipt.status,
      });
    }
    return { challengeId: id, retryAfter: 60 };
  }
  async verify(purpose: Purpose, id: string, code: string) {
    const result = await this.tx(async (t) => {
      const {
        rows: [o],
      } = await t.query(
        `SELECT * FROM rateus_private.master_codes WHERE id=$1 AND purpose=$2 AND state='sent' AND attempts<5 AND created_at>now()-interval '10 minutes' FOR UPDATE`,
        [id, purpose],
      );
      if (!o) return null;
      if (
        !timingSafeEqual(
          Buffer.from(o.digest, "hex"),
          Buffer.from(this.hash(id + ":" + code), "hex"),
        )
      ) {
        await t.query(
          "UPDATE rateus_private.master_codes SET attempts=attempts+1 WHERE id=$1",
          [id],
        );
        if (purpose === "login")
          await this.event(t, "login_code_entered", null, o.anon_id, {
            result: "wrong",
          });
        return null;
      }
      await t.query(
        `UPDATE rateus_private.master_codes SET state='used' WHERE id=$1`,
        [id],
      );
      if (purpose === "login")
        await this.event(t, "login_code_entered", null, o.anon_id, {
          result: "ok",
        });
      if (purpose === "claim")
        return this.createClaim(t, o.specialist_id, o.phone, o.anon_id);
      const mapped = await this.mappedLogin(t, o.phone);
      if (mapped)
        return {
          userId: mapped.user_id as string,
          phone: o.phone as string,
          sid: (mapped.specialist_id ?? null) as number | null,
          anon: o.anon_id as string,
          kind: (mapped.role === "admin" ? "admin" : "known") as LoginKind,
          mapped: true,
        };
      const target = await this.target(t, o.phone);
      const direct = target ? null : await this.profilePhoneLogin(t, o.phone, o.anon_id);
      if (direct)
        return {
          ...direct,
          phone: o.phone as string,
          anon: o.anon_id as string,
          kind: "known" as LoginKind,
        };
      if (!target)
        return {
          ticket: this.ticket(o.phone),
          anon: o.anon_id as string,
          pending: await this.pendingClaim(t, o.phone),
        };
      const sid = target.sid;
      if (target.claim) {
        const m = target.claim;
        await t.query(
          "UPDATE rateus_private.master_claims SET verified_at=now(),anon_id=$2 WHERE claim_id=$1",
          [m.claim_id, o.anon_id],
        );
        await this.event(t, "claim_code_verified", sid, o.anon_id);
        if ((m.needs_review || (await this.hasPrior(t, sid))) && !m.reviewed_by)
          return {
            message:
              "Номер подтверждён. Требуется ручная сверка администратором. Войдите после подтверждения.",
          };
        await this.bind(t, m.claim_id, o.anon_id, false);
      }
      const {
        rows: [i],
      } = await t.query(
        "SELECT user_id FROM rateus_private.master_identity WHERE phone=$1 AND specialist_id=$2",
        [o.phone, sid],
      );
      const uid = i?.user_id ?? target.userId;
      if (!uid) fail(409, "Профиль не привязан");
      return {
        userId: uid as string,
        phone: o.phone as string,
        sid: sid as number | null,
        anon: o.anon_id as string,
        kind: "known" as LoginKind,
        mapped: false,
      };
    });
    if (!result) throw new AccessError(400, wrong);
    if ("ticket" in result) {
      await this.event(this.db, "login_success", null, result.anon, {
        kind: "new",
      });
      return {
        kind: "new" as LoginKind,
        ticket: result.ticket,
        pending: result.pending,
      };
    }
    if (!("userId" in result)) {
      if (result.requestId && this.requestCreated)
        void this.requestCreated(result.requestId).catch(() => {});
      return { message: result.message };
    }
    const session = await this.adapter.session(
      result.userId,
      result.phone,
      result.mapped,
    );
    await this.event(this.db, "login_success", result.sid, result.anon, {
      kind: result.kind,
    });
    await this.db.query(
      `UPDATE rateus_private.master_claims m SET first_login_at=now() FROM specialists s WHERE m.specialist_id=$1 AND s.id=m.specialist_id AND s.owner_user_id::text=$2 AND m.bound_user=$2 AND m.phone=$3 AND m.first_login_at IS NULL AND m.legacy`,
      [result.sid, result.userId, result.phone],
    );
    return { session, kind: result.kind };
  }
  private async createClaim(
    t: PoolClient,
    sid: number,
    phone: string,
    anon: string,
  ): Promise<{ requestId?: number; message: string }> {
    const currentOwner = await this.checkNew(t, sid);
    if (currentOwner) {
      const {
        rows: [exists],
      } = await t.query(
        `SELECT claim_id FROM rateus_private.master_claims WHERE specialist_id=$1 AND phone=$2 AND disputed_owner IS NOT NULL AND dispute_decision IS NULL`,
        [sid, phone],
      );
      if (exists) return { message: "Спор уже передан администратору." };
      const {
        rows: [self],
      } = await t.query(
        "SELECT 1 FROM rateus_private.master_identity WHERE specialist_id=$1 AND phone=$2 AND user_id=$3",
        [sid, phone, currentOwner],
      );
      if (self)
        return {
          message:
            "Этот профиль уже привязан к вашему номеру. Войдите по WhatsApp.",
        };
      const {
        rows: [c],
      } = await t.query(
        `INSERT INTO claim_requests(specialist_id,phone,status) VALUES($1,$2,'pending') RETURNING id`,
        [sid, phone],
      );
      await t.query(
        `INSERT INTO rateus_private.master_claims(claim_id,specialist_id,phone,anon_id,verified_at,disputed_owner) VALUES($1,$2,$3,$4,now(),$5)`,
        [c.id, sid, phone, anon, currentOwner],
      );
      await this.event(t, "claim_code_verified", sid, anon);
      await this.event(t, "claim_request_created", sid, anon, {
        dispute: true,
      });
      return {
        requestId: Number(c.id),
        message:
          "Заявка принята как спор о профиле. Администратор проверит её. Владелец пока не изменён.",
      };
    }
    if (
      (
        await t.query(
          `SELECT 1 FROM rateus_private.master_claims WHERE legacy AND phone=$1 AND specialist_id=$2`,
          [phone, sid],
        )
      ).rowCount
    )
      return {
        message:
          "Ваша заявка уже одобрена. Войдите по номеру WhatsApp.",
      };
    const {
      rows: [c],
    } = await t.query(
      `INSERT INTO claim_requests(specialist_id,phone,status) VALUES($1,$2,'pending') RETURNING id`,
      [sid, phone],
    );
    await t.query(
      `INSERT INTO rateus_private.master_claims(claim_id,specialist_id,phone,anon_id,verified_at,needs_review) VALUES($1,$2,$3,$4,now(),EXISTS(SELECT 1 FROM users WHERE specialist_id=$2))`,
      [c.id, sid, phone, anon],
    );
    await this.event(t, "claim_code_verified", sid, anon);
    await this.event(t, "claim_request_created", sid, anon);
    return {
      requestId: Number(c.id),
      message: "Номер подтверждён. Заявка отправлена администратору.",
    };
  }
  private async hasPrior(t: PoolClient, sid: number) {
    return !!(
      await t.query("SELECT 1 FROM users WHERE specialist_id=$1 LIMIT 1", [sid])
    ).rowCount;
  }
  private async bind(
    t: PoolClient,
    cid: number,
    anon: string,
    notify: boolean,
  ) {
    const {
      rows: [m],
    } = await t.query(
      `SELECT m.*,c.status FROM rateus_private.master_claims m JOIN claim_requests c ON c.id=m.claim_id AND c.specialist_id=m.specialist_id WHERE m.claim_id=$1 FOR UPDATE OF m,c`,
      [cid],
    );
    if (
      !m?.verified_at ||
      m.status !== (m.legacy ? "approved" : "pending") ||
      m.bound_user
    )
      fail(409, "Заявка не готова к привязке");
    const s = await this.free(t, m.specialist_id);
    if ((m.needs_review || (await this.hasPrior(t, s.id))) && !m.reviewed_by)
      fail(409, "Требуется ручная сверка администратором");
    await t.query("SELECT pg_advisory_xact_lock(94217,hashtext($1))", [
      m.phone,
    ]);
    if (
      (
        await t.query(
          "SELECT 1 FROM rateus_private.master_identity WHERE phone=$1 OR specialist_id=$2",
          [m.phone, s.id],
        )
      ).rowCount
    )
      fail(409, "Номер или профиль уже привязан");
    const a = await this.adapter.account(t, m.phone);
    if (/@who\.kz$/i.test(a.email))
      fail(409, "Старый аккаунт не изменён. Обратитесь в поддержку.");
    const r = await t.query(
      `INSERT INTO users(id,email,role,specialist_id,onboarding_completed) VALUES($1,$2,'specialist',$3,true) ON CONFLICT(id) DO UPDATE SET role='specialist',specialist_id=$3,onboarding_completed=true WHERE users.role<>'admin' AND users.email NOT ILIKE '%@who.kz' AND (users.specialist_id IS NULL OR users.specialist_id=$3) RETURNING id`,
      [a.id, a.email, s.id],
    );
    if (!r.rowCount) fail(409, "Нельзя привязать этот аккаунт");
    await t.query(
      "UPDATE specialists SET owner_user_id=$1 WHERE id=$2 AND owner_user_id IS NULL",
      [a.id, s.id],
    );
    await t.query(
      "INSERT INTO rateus_private.master_identity(phone,user_id,specialist_id,bound_at) VALUES($1,$2,$3,clock_timestamp())",
      [m.phone, a.id, s.id],
    );
    await t.query(
      `UPDATE claim_requests SET status='approved',resolved_at=coalesce(resolved_at,now()),claim_token=NULL,token_expires_at=NULL WHERE id=$1`,
      [cid],
    );
    await t.query(
      "UPDATE rateus_private.master_claims SET bound_user=$2 WHERE claim_id=$1",
      [cid, a.id],
    );
    await t.query(
      "DELETE FROM rateus_private.revoked_owners WHERE specialist_id=$1 AND user_id=$2",
      [s.id, a.id],
    );
    await this.event(t, "claim_approved", s.id, anon, { legacy: m.legacy });
    if (notify)
      await t.query(
        `INSERT INTO specialist_reminders(specialist_id,claim_request_id,phone,reminder_type,status,message_text,dedupe_key,scheduled_at) VALUES($1,$2,$3,'claim_approved','queued',$4,$5,now())`,
        [
          s.id,
          cid,
          m.phone.slice(1),
          `Ваш профиль „${s.name}“ на Rateus одобрен. Войдите по номеру телефона: https://www.rateus.kz/login`,
          "verified-approval:" + cid,
        ],
      );
  }
  /**
   * The verified login number is the contact number of exactly one profile:
   * the code proves the person holds that number, so open that profile directly
   * (owner's existing account, or bind a free profile). Falls back to the normal
   * search/claim flow if anything does not fit.
   */
  private async profilePhoneLogin(
    t: PoolClient,
    phone: string,
    anon: string,
  ): Promise<{ userId: string; sid: number; mapped: boolean } | null> {
    const digits = String(phone).replace(/\D/g, "").slice(-10);
    if (digits.length !== 10 || (await this.isBound(t, phone))) return null;
    const { rows } = await t.query(
      `SELECT id,owner_user_id FROM specialists WHERE is_active AND (right(regexp_replace(coalesce(phone,''),'\\D','','g'),10)=$1 OR right(regexp_replace(coalesce(whatsapp,''),'\\D','','g'),10)=$1) LIMIT 2`,
      [digits],
    );
    if (rows.length !== 1) return null;
    const sid = Number(rows[0].id);
    await t.query("SAVEPOINT profile_phone");
    try {
      if (rows[0].owner_user_id) {
        const {
          rows: [u],
        } = await t.query(
          `SELECT u.id::text AS uid FROM users u LEFT JOIN rateus_private.login_phones l ON l.user_id=u.id::text LEFT JOIN rateus_private.master_identity i ON i.user_id=u.id::text WHERE u.id::text=$1 AND u.specialist_id=$2 AND u.role='specialist' AND l.phone IS NULL AND i.phone IS NULL`,
          [String(rows[0].owner_user_id), sid],
        );
        if (!u) {
          await t.query("ROLLBACK TO SAVEPOINT profile_phone");
          return null;
        }
        await t.query(
          "INSERT INTO rateus_private.login_phones(phone,user_id,bound_by) VALUES($1,$2,'profile-phone')",
          [phone, u.uid],
        );
        await this.event(t, "login_profile_phone", sid, anon, { owned: true });
        await t.query("RELEASE SAVEPOINT profile_phone");
        return { userId: u.uid, sid, mapped: true };
      }
      if (await this.checkNew(t, sid)) throw Error("owned");
      const {
        rows: [c],
      } = await t.query(
        `INSERT INTO claim_requests(specialist_id,phone,status) VALUES($1,$2,'pending') RETURNING id`,
        [sid, phone],
      );
      await t.query(
        `INSERT INTO rateus_private.master_claims(claim_id,specialist_id,phone,anon_id,verified_at,reviewed_by) VALUES($1,$2,$3,$4,now(),'profile-phone')`,
        [c.id, sid, phone, anon],
      );
      await this.bind(t, Number(c.id), anon, false);
      const {
        rows: [i],
      } = await t.query(
        "SELECT user_id FROM rateus_private.master_identity WHERE phone=$1 AND specialist_id=$2",
        [phone, sid],
      );
      await this.event(t, "login_profile_phone", sid, anon, { owned: false });
      await t.query("RELEASE SAVEPOINT profile_phone");
      return { userId: String(i.user_id), sid, mapped: false };
    } catch {
      await t.query("ROLLBACK TO SAVEPOINT profile_phone");
      return null;
    }
  }
  private async mappedLogin(t: Pick<Pool, "query">, phone: string) {
    const {
      rows: [m],
    } = await t.query(
      `SELECT l.user_id,u.role,u.specialist_id FROM rateus_private.login_phones l JOIN users u ON u.id::text=l.user_id WHERE l.phone=$1 AND (u.role='admin' OR (u.role='specialist' AND u.specialist_id IS NOT NULL))`,
      [phone],
    );
    return m ?? null;
  }
  private async isBound(t: Pick<Pool, "query">, phone: string) {
    return (
      (await this.mappedLogin(t, phone)) ||
      (
        await t.query(
          "SELECT 1 FROM rateus_private.master_identity WHERE phone=$1",
          [phone],
        )
      ).rowCount
    );
  }
  /** Proof that this number passed a WhatsApp code, for the "find yourself" step only. */
  private ticket(phone: string) {
    const body = Buffer.from(
      JSON.stringify({ p: phone, e: Date.now() + 30 * 60_000 }),
    ).toString("base64url");
    return body + "." + this.hash("ticket:" + body);
  }
  private readTicket(ticket: unknown) {
    const [body, sig] = typeof ticket === "string" ? ticket.split(".") : [];
    const expected = body ? this.hash("ticket:" + body) : "";
    if (
      !body ||
      !sig ||
      sig.length !== expected.length ||
      !timingSafeEqual(Buffer.from(sig), Buffer.from(expected))
    )
      fail(401, "Подтвердите номер кодом из WhatsApp ещё раз.");
    const v = JSON.parse(Buffer.from(body, "base64url").toString());
    if (typeof v.p !== "string" || !(v.e > Date.now()))
      fail(401, "Время подтверждения истекло. Получите новый код.");
    return v.p as string;
  }
  private async pendingClaim(t: Pick<Pool, "query">, phone: string) {
    const {
      rows: [r],
    } = await t.query(
      `SELECT s.name FROM rateus_private.master_claims m JOIN claim_requests c ON c.id=m.claim_id JOIN specialists s ON s.id=m.specialist_id WHERE m.phone=$1 AND m.verified_at IS NOT NULL AND c.status='pending' ORDER BY m.claim_id DESC LIMIT 1`,
      [phone],
    );
    return r ? { specialistName: r.name as string } : null;
  }
  async unowned(ticket: unknown, query: string, prefer: number) {
    const phone = this.readTicket(ticket);
    // Suggest (never grant) the single free profile whose contact number equals
    // the verified login number; claiming still goes through admin approval.
    const digits = String(phone).replace(/\D/g, "").slice(-10);
    const { rows: hits } = await this.db.query(
      `SELECT id FROM specialists WHERE owner_user_id IS NULL AND is_active AND $1<>'' AND (right(regexp_replace(coalesce(phone,''),'\\D','','g'),10)=$1 OR right(regexp_replace(coalesce(whatsapp,''),'\\D','','g'),10)=$1) LIMIT 2`,
      [digits],
    );
    const match = hits.length === 1 ? Number(hits[0].id) : 0;
    const q = query
      .trim()
      .slice(0, 60)
      .replace(/[\\%_]/g, (c) => "\\" + c);
    const { rows } = await this.db.query(
      `SELECT id,name,city,category,image_url,trusted_rating,review_count,owner_user_id IS NOT NULL AS owned FROM specialists WHERE (owner_user_id IS NULL AND is_active AND $1<>'' AND name ILIKE '%'||$1||'%') OR id=$2 OR id=$3 ORDER BY (id=$3) DESC,(id=$2) DESC,review_count DESC,id LIMIT 20`,
      [q, prefer || 0, match],
    );
    return rows.map((r) => ({
      id: r.id as number,
      name: r.name as string,
      city: r.city as string | null,
      category: categoryLabels[r.category] ?? null,
      imageUrl: (r.image_url as string) || null,
      rating: Number(r.trusted_rating) || 0,
      reviewCount: Number(r.review_count) || 0,
      owned: !!r.owned,
      phoneMatch: match > 0 && r.id === match,
    }));
  }
  async thisIsMe(ticket: unknown, sid: number, anon: string) {
    const phone = this.readTicket(ticket);
    const r = await this.tx(async (t) => {
      if (await this.isBound(t, phone)) fail(409, bound);
      await this.event(t, "login_claim_this_is_me", sid, anon);
      return this.createClaim(t, sid, phone, anon);
    });
    if (r.requestId && this.requestCreated)
      void this.requestCreated(r.requestId).catch(() => {});
    return { message: r.message };
  }
  async createProfile(
    ticket: unknown,
    input: {
      name: string;
      city: string;
      category: string;
      anonId: string;
      attribution?: Record<string, string | undefined>;
      referredBy?: number;
    },
    ip: string,
  ) {
    const phone = this.readTicket(ticket);
    const created = await this.tx(async (t) => {
      await t.query("SELECT pg_advisory_xact_lock(94217,hashtext($1))", [
        phone,
      ]);
      if (await this.isBound(t, phone)) fail(409, bound);
      const a = await this.adapter.account(t, phone);
      const {
        rows: [s],
      } = await t.query(
        `INSERT INTO specialists(name,specialty,bio,image_url,category,city,country,status,is_active,owner_user_id,referred_by_specialist_id) VALUES($1,$2,'','',$3,$4,$5,'pending',false,$6,(SELECT id FROM specialists WHERE id=$7)) RETURNING id`,
        [
          input.name,
          categoryLabels[input.category] ?? input.category,
          input.category,
          input.city,
          input.city === "Ташкент" ? "UZ" : "KZ",
          a.id,
          input.referredBy ?? null,
        ],
      );
      const u = await t.query(
        `INSERT INTO users(id,email,role,specialist_id,onboarding_completed,acquisition) VALUES($1,$2,'specialist',$3,true,$4) ON CONFLICT(id) DO UPDATE SET role='specialist',specialist_id=$3,onboarding_completed=true WHERE users.role='client' AND users.specialist_id IS NULL RETURNING id`,
        [a.id, a.email, s.id, JSON.stringify(input.attribution ?? {})],
      );
      if (!u.rowCount)
        fail(
          409,
          "Этот номер связан с другим аккаунтом. Напишите в поддержку.",
        );
      // bound_at stays NULL: a profile created by its owner has no client data to protect.
      await t.query(
        "INSERT INTO rateus_private.master_identity(phone,user_id,specialist_id) VALUES($1,$2,$3)",
        [phone, a.id, s.id],
      );
      for (const doc of ["terms", "privacy", "offer"] as const)
        await t.query(
          "INSERT INTO legal_consents(user_id,document_type,document_version,ip_address) VALUES($1,$2,$3,$4)",
          [a.id, doc, LEGAL_DOCUMENT_VERSIONS[doc], ip],
        );
      await this.event(t, "login_profile_created", s.id, input.anonId, {
        utm: input.attribution ?? {},
      });
      return { userId: a.id, sid: s.id as number };
    });
    try {
      return {
        specialistId: created.sid,
        session: await this.adapter.session(created.userId, phone),
      };
    } catch {
      fail(
        503,
        "Профиль создан. Войдите по номеру ещё раз, чтобы открыть кабинет.",
      );
    }
  }
  /** Admin: which number signs in to this specialist's existing account. */
  async loginPhone(sid: number) {
    const { rows } = await this.db.query(
      `SELECT u.id::text AS uid,u.email,(s.owner_user_id::text=u.id::text) AS owner,l.phone AS mapped,i.phone AS claimed FROM specialists s JOIN users u ON u.specialist_id=s.id AND u.role='specialist' LEFT JOIN rateus_private.login_phones l ON l.user_id=u.id::text LEFT JOIN rateus_private.master_identity i ON i.user_id=u.id::text WHERE s.id=$1 ORDER BY owner DESC NULLS LAST LIMIT 2`,
      [sid],
    );
    const a = rows[0];
    return {
      hasAccount: !!a,
      ambiguous: rows.length > 1 && !a?.owner,
      phone: (a?.mapped ?? a?.claimed ?? null) as string | null,
      source: a?.mapped ? "admin" : a?.claimed ? "claim" : null,
    };
  }
  async setLoginPhone(sid: number, input: string | null, admin: string) {
    return this.tx(async (t) => {
      const { rows } = await t.query(
        `SELECT u.id::text AS uid,(s.owner_user_id::text=u.id::text) AS owner FROM specialists s JOIN users u ON u.specialist_id=s.id AND u.role='specialist' WHERE s.id=$1 ORDER BY owner DESC NULLS LAST LIMIT 2 FOR UPDATE OF u`,
        [sid],
      );
      if (!rows.length)
        fail(
          409,
          "У профиля нет аккаунта. Специалист может войти по номеру и нажать «Это я».",
        );
      if (rows.length > 1 && !rows[0].owner)
        fail(409, "У профиля несколько аккаунтов. Нужна ручная проверка.");
      const uid = rows[0].uid as string;
      if (input === null) {
        await t.query(
          "DELETE FROM rateus_private.login_phones WHERE user_id=$1",
          [uid],
        );
        return { phone: null };
      }
      const phone = normalizeClaimPhone(input);
      if (!phone) fail(400, "Введите казахстанский мобильный номер");
      await t.query("SELECT pg_advisory_xact_lock(94217,hashtext($1))", [
        phone,
      ]);
      const taken = await t.query(
        `SELECT 1 FROM rateus_private.login_phones WHERE phone=$1 AND user_id<>$2 UNION ALL SELECT 1 FROM rateus_private.master_identity WHERE phone=$1 AND user_id<>$2`,
        [phone, uid],
      );
      if (taken.rowCount)
        fail(409, "Этот номер уже привязан к другому аккаунту");
      await t.query(
        "DELETE FROM rateus_private.login_phones WHERE user_id=$1",
        [uid],
      );
      await t.query(
        "INSERT INTO rateus_private.login_phones(phone,user_id,bound_by) VALUES($1,$2,$3)",
        [phone, uid, admin],
      );
      return { phone };
    });
  }
  async resolveDispute(
    cid: number,
    admin: string,
    decision: "keep" | "transfer",
    expectedOwner: string,
  ) {
    return this.tx(async (t) => {
      const {
        rows: [m],
      } = await t.query(
        `SELECT m.*,c.status FROM rateus_private.master_claims m JOIN claim_requests c ON c.id=m.claim_id WHERE m.claim_id=$1 FOR UPDATE OF m,c`,
        [cid],
      );
      if (
        !m?.disputed_owner ||
        !m.verified_at ||
        m.dispute_decision ||
        m.status !== "pending"
      )
        fail(409, "Спор не открыт. Обновите список.");
      const s = await this.free(t, m.specialist_id, true);
      if (!expectedOwner || String(s.owner_user_id) !== expectedOwner)
        fail(409, "Владелец изменился. Обновите список и проверьте решение.");
      if (decision === "transfer") {
        await t.query(
          `INSERT INTO rateus_private.revoked_owners VALUES($1,$2) ON CONFLICT DO NOTHING`,
          [s.id, expectedOwner],
        );
        await t.query(
          `DELETE FROM rateus_private.master_identity WHERE specialist_id=$1 AND user_id=$2`,
          [s.id, expectedOwner],
        );
        await t.query(
          `UPDATE users SET specialist_id=NULL,role='client' WHERE id::text=$1 AND specialist_id=$2 AND role='specialist' AND email NOT ILIKE '%@who.kz'`,
          [expectedOwner, s.id],
        );
        await t.query("UPDATE specialists SET owner_user_id=NULL WHERE id=$1", [
          s.id,
        ]);
        await t.query(
          "UPDATE rateus_private.master_claims SET reviewed_by=$2 WHERE claim_id=$1",
          [cid, admin],
        );
        await this.bind(t, cid, m.anon_id, true);
        const {
          rows: [newOwner],
        } = await t.query("SELECT owner_user_id FROM specialists WHERE id=$1", [
          s.id,
        ]);
        if (String(newOwner.owner_user_id) === expectedOwner)
          fail(409, "Заявитель уже владелец. Выберите «Оставить владельца».");
      } else
        await t.query(
          "UPDATE claim_requests SET status='rejected',resolved_at=now() WHERE id=$1",
          [cid],
        );
      await t.query(
        "UPDATE rateus_private.master_claims SET dispute_decision=$2,decision_by=$3,decision_at=now() WHERE claim_id=$1",
        [cid, decision, admin],
      );
      return { decision };
    });
  }
  async approve(cid: number, admin: string, manual: boolean) {
    return this.tx(async (t) => {
      const {
        rows: [m],
      } = await t.query(
        "SELECT * FROM rateus_private.master_claims WHERE claim_id=$1 FOR UPDATE",
        [cid],
      );
      if (!m)
        fail(
          409,
          "Нет подтверждения номера. Нужна новая заявка с WhatsApp-кодом.",
        );
      if (m.disputed_owner)
        fail(409, "Для спора выберите решение администратора");
      if (m.bound_user)
        return { notificationStatus: m.legacy ? "not_requested" : "queued" };
      if (m.needs_review || (await this.hasPrior(t, m.specialist_id))) {
        if (!manual)
          fail(409, "Сначала выполните ручную сверку старого доступа");
        await this.free(t, m.specialist_id);
        await t.query(
          "UPDATE rateus_private.master_claims SET reviewed_by=$2 WHERE claim_id=$1",
          [cid, admin],
        );
      }
      if (m.legacy) return { notificationStatus: "not_requested" }; // No historical outreach. Bind only on fresh OTP login.
      await this.bind(t, cid, m.anon_id, true);
      return { notificationStatus: "queued" };
    });
  }
}
