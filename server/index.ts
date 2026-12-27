import { metaSchema, registerMetaWebhook, purgeMeta } from './wa-meta-webhook';
import { waProvider, cloud } from './wa-cloud';
import { scoreSchema } from './wa-score-replies';
import {recoverInterruptedInvites} from "./master-access/invites";
import {prepareMasterAccess} from "./master-access/schema";
import express, { type Request, Response, NextFunction } from "express";
import { registerRoutes, processWaIncoming } from "./routes";
import { isSensitiveApiResponsePath } from "./admin-enquiry-security";
import { serveStatic } from "./static";
import { createServer } from "http";
import { storage } from "./storage";
import { db, pool } from "./db";
import { runRatingWindowMigration } from "./rating-window";
import { withDbSource } from "./db-egress";
import { nextAltegioSyncAt } from "./altegio-sync-schedule";
import { startWaWorkerLoop, getWaSettings } from "./whatsapp";
import { startSpecialistReminderLoop } from "./specialistReminders";
import { runVisitConfirmationScan } from "./visit-confirmations";
import { syncUpcomingAppointments, isAltegioConfigured } from "./altegio";
import { tryCreateMagicLinkForCompletedVisit } from "./routes";
import { readFileSync, existsSync } from "fs";
import { join } from "path";

const CYRILLIC_MAP: Record<string, string> = {
  'а':'a','б':'b','в':'v','г':'g','д':'d','е':'e','ё':'yo','ж':'zh',
  'з':'z','и':'i','й':'y','к':'k','л':'l','м':'m','н':'n','о':'o',
  'п':'p','р':'r','с':'s','т':'t','у':'u','ф':'f','х':'kh','ц':'ts',
  'ч':'ch','ш':'sh','щ':'shch','ъ':'','ы':'y','ь':'','э':'e','ю':'yu',
  'я':'ya','ә':'a','і':'i','ң':'n','ғ':'g','ү':'u','ұ':'u','қ':'k',
  'ө':'o','һ':'h','ґ':'g','є':'ye','ї':'yi',
};

function transliterate(text: string): string {
  return text.toLowerCase().split('').map(c => CYRILLIC_MAP[c] ?? c).join('');
}

function generateSpecialistSlug(name: string, category: string): string {
  const translitName = transliterate(name)
    .replace(/[^a-z0-9]/g, '')
    .slice(0, 20);
  return `${translitName}${category}`;
}

// Load runtime env vars baked during build
try {
  console.log(`[STARTUP] __dirname=${__dirname}, cwd=${process.cwd()}`);
  const candidates = [
    join(process.cwd(), ".env.runtime"),
    join(process.cwd(), "dist", ".env.runtime"),
    join(__dirname, ".env.runtime"),
    join(__dirname, "..", ".env.runtime"),
  ];
  for (const envPath of candidates) {
    if (existsSync(envPath)) {
      const content = readFileSync(envPath, "utf-8");
      let loaded = 0;
      for (const line of content.split("\n")) {
        const eqIdx = line.indexOf("=");
        if (eqIdx === -1) continue;
        const key = line.slice(0, eqIdx).trim();
        const value = line.slice(eqIdx + 1).trim();
        if (key && value && !process.env[key]) {
          process.env[key] = value;
          loaded++;
        }
      }
      if (loaded > 0) {
        console.log(`[STARTUP] Loaded ${loaded} env vars from ${envPath}`);
      }
      break;
    }
  }
} catch (e) {
  // ignore - file may not exist in dev
}

// Build version marker - helps verify which version is deployed
const BUILD_VERSION = "2026-05-12-v106-optout-expand";
console.log(`[STARTUP] Build version: ${BUILD_VERSION}`);
const envKeys = Object.keys(process.env).sort();
console.log(`[STARTUP] Total env vars: ${envKeys.length}, ALTEGIO keys: ${envKeys.filter(k => k.includes("ALTEGIO")).join(", ") || "NONE"}`);

const app = express();
app.use((req, _res, next) => {
  // Group by route family; never use URLs containing IDs, tokens or UTM values.
  const family = /^\/api\/(admin|specialists|specialist|analytics|reviews|altegio|master-access)(?:\/|$)/.exec(req.path)?.[1];
  withDbSource(family ? `http_${family}` : "http_other", next);
});
const httpServer = createServer(app);
// Verify the exact bytes. Neither the JSON parser nor request logger sees this route.
const drainMeta = registerMetaWebhook(app,pool,processWaIncoming);

declare module "http" {
  interface IncomingMessage {
    rawBody: unknown;
  }
}

app.use(
  express.json({
    verify: (req, _res, buf) => {
      req.rawBody = buf;
    },
  }),
);

app.use(express.urlencoded({ extended: false }));

export function log(message: string, source = "express") {
  const formattedTime = new Date().toLocaleTimeString("en-US", {
    hour: "numeric",
    minute: "2-digit",
    second: "2-digit",
    hour12: true,
  });

  console.log(`${formattedTime} [${source}] ${message}`);
}

app.use((req, res, next) => {
  const start = Date.now();
  const path = req.path;
  const isVisitConfirmationPath = /^\/api\/visit-confirmations\/[^/]+/.test(path);
  const suppressResponseBodyLog =
    path.startsWith("/api/master-access/") || path.startsWith("/api/admin/claim-requests") || isVisitConfirmationPath || isSensitiveApiResponsePath(path);
  const loggedPath = isVisitConfirmationPath
    ? path.replace(/^\/api\/visit-confirmations\/[^/]+/, "/api/visit-confirmations/[redacted]")
    : path;
  let capturedJsonResponse: Record<string, any> | undefined = undefined;

  const originalResJson = res.json;
  res.json = function (bodyJson, ...args) {
    if (!suppressResponseBodyLog) capturedJsonResponse = bodyJson;
    return originalResJson.apply(res, [bodyJson, ...args]);
  };

  res.on("finish", () => {
    const duration = Date.now() - start;
    if (path.startsWith("/api")) {
      let logLine = `${req.method} ${loggedPath} ${res.statusCode} in ${duration}ms`;
      if (capturedJsonResponse) {
        logLine += ` :: ${JSON.stringify(capturedJsonResponse)}`;
      }

      log(logLine);
    }
  });

  next();
});

(async () => {
  // Independent of legacy migrations: an unrelated duplicate-index failure
  // must not skip columns required by analytics and account creation.
  await pool.query(`
    ALTER TABLE analytics_events ADD COLUMN IF NOT EXISTS metadata jsonb;
    ALTER TABLE users ADD COLUMN IF NOT EXISTS acquisition jsonb;
    ALTER TABLE bookings ADD COLUMN IF NOT EXISTS altegio_record_hash text;
    ALTER TABLE bookings ADD COLUMN IF NOT EXISTS wa_consent_at timestamp;
    ALTER TABLE specialists ADD COLUMN IF NOT EXISTS booking_location_id integer;
    ALTER TABLE specialists ADD COLUMN IF NOT EXISTS booking_staff_id integer;
    ALTER TABLE specialists ADD COLUMN IF NOT EXISTS booking_staff_name text;
    ALTER TABLE specialists ADD COLUMN IF NOT EXISTS booking_linked_at timestamp;
  `);
  // Auto-migrate: ensure all new columns exist BEFORE any queries
  try {
    console.log("[STARTUP] Running auto-migrations...");
    await pool.query(`
      ALTER TABLE specialists ADD COLUMN IF NOT EXISTS base_service_name text;
      ALTER TABLE specialists ADD COLUMN IF NOT EXISTS base_service_price integer;
      ALTER TABLE reviews ADD COLUMN IF NOT EXISTS price_mismatch boolean NOT NULL DEFAULT false;
      ALTER TABLE bookings ADD COLUMN IF NOT EXISTS altegio_appointment_id integer;
      ALTER TABLE bookings ADD COLUMN IF NOT EXISTS altegio_staff_id integer;
      ALTER TABLE bookings ADD COLUMN IF NOT EXISTS updated_from text;
      ALTER TABLE bookings ADD COLUMN IF NOT EXISTS altegio_sync_status text;
      ALTER TABLE bookings ADD COLUMN IF NOT EXISTS altegio_sync_error text;
      ALTER TABLE specialists ADD COLUMN IF NOT EXISTS altegio_staff_id integer;
      ALTER TABLE specialists ADD COLUMN IF NOT EXISTS altegio_company_id integer;
      ALTER TABLE specialists ADD COLUMN IF NOT EXISTS altegio_connection_status text DEFAULT 'disconnected';
      ALTER TABLE specialists ADD COLUMN IF NOT EXISTS altegio_history_status text NOT NULL DEFAULT 'unknown';
      ALTER TABLE specialists ADD COLUMN IF NOT EXISTS altegio_history_checked_at timestamp;
      ALTER TABLE specialists ADD COLUMN IF NOT EXISTS altegio_history_error text;
      ALTER TABLE specialists ADD COLUMN IF NOT EXISTS booking_url text;
      CREATE TABLE IF NOT EXISTS rating_theme (
        id serial PRIMARY KEY,
        enabled boolean NOT NULL DEFAULT false,
        icon_type text NOT NULL DEFAULT 'emoji',
        emoji text,
        image_url text,
        color text DEFAULT '#facc15',
        label text,
        start_date timestamp,
        end_date timestamp,
        updated_at timestamp DEFAULT now()
      );
      ALTER TABLE specialists ADD COLUMN IF NOT EXISTS whatsapp text;
      ALTER TABLE specialists ADD COLUMN IF NOT EXISTS instagram text;
      ALTER TABLE specialists ADD COLUMN IF NOT EXISTS country text NOT NULL DEFAULT 'KZ';
      -- Soft activation onboarding (v117)
      ALTER TABLE users ADD COLUMN IF NOT EXISTS onboarding_path text;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS onboarding_path_chosen_at timestamp;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS notification_channel text DEFAULT 'in_app' NOT NULL;
      CREATE TABLE IF NOT EXISTS specialist_activation (
        id serial PRIMARY KEY,
        user_id uuid NOT NULL UNIQUE,
        selected_path text,
        completed_steps text NOT NULL DEFAULT '{}',
        activation_score integer NOT NULL DEFAULT 0,
        completed_at timestamp,
        dismissed_at timestamp,
        created_at timestamp NOT NULL DEFAULT now(),
        updated_at timestamp NOT NULL DEFAULT now()
      );
      -- Backfill selected_path from legacy users.onboarding_path (safe, idempotent)
      INSERT INTO specialist_activation (user_id, selected_path, created_at, updated_at)
      SELECT u.id, u.onboarding_path, COALESCE(u.onboarding_path_chosen_at, now()), now()
      FROM users u
      WHERE u.onboarding_path IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM specialist_activation sa WHERE sa.user_id = u.id);
      -- Migrate legacy altegio_booking_url → booking_url (only if old column exists, no overwrite)
      DO $$
      BEGIN
        IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='specialists' AND column_name='altegio_booking_url') THEN
          UPDATE specialists SET booking_url = altegio_booking_url WHERE booking_url IS NULL AND altegio_booking_url IS NOT NULL;
        END IF;
      END $$;
      ALTER TABLE bookings ADD COLUMN IF NOT EXISTS altegio_retry_count integer DEFAULT 0;
      ALTER TABLE bookings ADD COLUMN IF NOT EXISTS altegio_last_retry_at timestamp;
      ALTER TABLE bookings ADD COLUMN IF NOT EXISTS not_completed_at timestamp;
      ALTER TABLE bookings ADD COLUMN IF NOT EXISTS external_payment_id text;
      ALTER TABLE bookings ADD COLUMN IF NOT EXISTS altegio_operation_id text;
      ALTER TABLE reviews ADD COLUMN IF NOT EXISTS internal_state text;
      ALTER TABLE bookings ADD COLUMN IF NOT EXISTS refund_detected_at timestamp;
      ALTER TABLE specialists ADD COLUMN IF NOT EXISTS refund_rate integer DEFAULT 0;
      ALTER TABLE bookings ADD COLUMN IF NOT EXISTS ready_to_complete_at timestamp;
      ALTER TABLE bookings ADD COLUMN IF NOT EXISTS payment_requested_at timestamp;
      ALTER TABLE bookings ADD COLUMN IF NOT EXISTS completion_type text;
      ALTER TABLE bookings ADD COLUMN IF NOT EXISTS visit_trust_weight real;
      ALTER TABLE analytics_events ADD COLUMN IF NOT EXISTS anon_id text;
      ALTER TABLE specialists ADD COLUMN IF NOT EXISTS trusted_reviews_count integer DEFAULT 0;
      ALTER TABLE specialists ADD COLUMN IF NOT EXISTS verified_visit_score integer DEFAULT 0;
      ALTER TABLE bookings ADD COLUMN IF NOT EXISTS payment_status text DEFAULT 'unpaid' NOT NULL;
      ALTER TABLE bookings ADD COLUMN IF NOT EXISTS payment_received_at timestamp;
      ALTER TABLE bookings ADD COLUMN IF NOT EXISTS review_eligibility boolean;
      ALTER TABLE bookings ADD COLUMN IF NOT EXISTS review_eligibility_reason text;
      ALTER TABLE bookings ADD COLUMN IF NOT EXISTS altegio_client_id integer;
      ALTER TABLE bookings ADD COLUMN IF NOT EXISTS first_visit_status text NOT NULL DEFAULT 'unknown';
      ALTER TABLE bookings ADD COLUMN IF NOT EXISTS is_guest boolean DEFAULT false;
      ALTER TABLE bookings ADD COLUMN IF NOT EXISTS normalized_phone text;
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='bookings' AND column_name='is_guest')
           AND NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='bookings' AND column_name='is_new_client') THEN
          ALTER TABLE bookings RENAME COLUMN is_guest TO is_new_client;
        END IF;
      END $$;
      ALTER TABLE bookings ADD COLUMN IF NOT EXISTS is_new_client boolean DEFAULT false;
      ALTER TABLE magic_links ADD COLUMN IF NOT EXISTS customer_phone text;
      ALTER TABLE magic_links ADD COLUMN IF NOT EXISTS opened_at timestamp;
      ALTER TABLE magic_links ADD COLUMN IF NOT EXISTS review_submitted_at timestamp;
      ALTER TABLE magic_links ADD COLUMN IF NOT EXISTS is_followup boolean NOT NULL DEFAULT false;
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='magic_links' AND column_name='user_id' AND is_nullable='NO') THEN
          ALTER TABLE magic_links ALTER COLUMN user_id DROP NOT NULL;
        END IF;
      END $$;
      DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_indexes WHERE indexname = 'idx_bookings_altegio_client_id') THEN
          CREATE INDEX idx_bookings_altegio_client_id ON bookings (altegio_client_id) WHERE altegio_client_id IS NOT NULL;
        END IF;
      END $$;
      DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_indexes WHERE indexname = 'idx_bookings_normalized_phone') THEN
          CREATE INDEX idx_bookings_normalized_phone ON bookings (normalized_phone) WHERE normalized_phone IS NOT NULL;
        END IF;
      END $$;
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='specialists' AND column_name='average_rating' AND data_type='integer') THEN
          ALTER TABLE specialists ALTER COLUMN average_rating TYPE real USING (average_rating::real / 10.0);
          ALTER TABLE specialists ALTER COLUMN trusted_rating TYPE real USING (trusted_rating::real / 10.0);
        END IF;
      END $$;
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM pg_constraint WHERE conname='bookings_status_check') THEN
          ALTER TABLE bookings DROP CONSTRAINT bookings_status_check;
        END IF;
      END $$;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS onboarding_seen_client boolean NOT NULL DEFAULT false;
      ALTER TABLE users ADD COLUMN IF NOT EXISTS onboarding_seen_pro boolean NOT NULL DEFAULT false;
      ALTER TABLE specialists ADD COLUMN IF NOT EXISTS first_review_celebrated boolean NOT NULL DEFAULT false;
      ALTER TABLE specialists ADD COLUMN IF NOT EXISTS rating_formed_celebrated boolean NOT NULL DEFAULT false;
      ALTER TABLE specialists ADD COLUMN IF NOT EXISTS celebration_seen_review_count integer NOT NULL DEFAULT 0;
      ALTER TABLE specialists ADD COLUMN IF NOT EXISTS celebration_seen_rating real NOT NULL DEFAULT 0;
      ALTER TABLE specialists ADD COLUMN IF NOT EXISTS celebration_peak_rating real NOT NULL DEFAULT 0;
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='bookings' AND column_name='customer_phone' AND is_nullable='NO') THEN
          ALTER TABLE bookings ALTER COLUMN customer_phone DROP NOT NULL;
        END IF;
      END $$;

      -- Atomic, self-cycling allocator for magic_links.short_code (1..9999).
      -- Replaces the old MAX()+1 logic that latched at 9999 forever and made
      -- every new review link collide on short_code=1. START 1000 skips the
      -- legacy cluster of short_code=1 rows so there is no transient collision.
      CREATE SEQUENCE IF NOT EXISTS magic_link_short_code_seq MINVALUE 1 MAXVALUE 9999 START 1000 CYCLE;

      CREATE TABLE IF NOT EXISTS altegio_webhook_log (
        id serial PRIMARY KEY,
        received_at timestamp DEFAULT now(),
        resource text,
        status text,
        event_type text,
        company_id integer,
        staff_id integer,
        appointment_id integer,
        client_phone text,
        matched_specialist_id integer,
        outcome text,
        signature_present boolean,
        raw_body text
      );
      CREATE TABLE IF NOT EXISTS wa_messages (
        id SERIAL PRIMARY KEY,
        booking_id INTEGER NOT NULL,
        specialist_id INTEGER NOT NULL,
        customer_phone TEXT NOT NULL,
        customer_name TEXT NOT NULL,
        specialist_name TEXT NOT NULL,
        review_link TEXT NOT NULL,
        message_type TEXT NOT NULL DEFAULT 'primary',
        status TEXT NOT NULL DEFAULT 'queued',
        template_index INTEGER NOT NULL DEFAULT 0,
        message_text TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        max_attempts INTEGER NOT NULL DEFAULT 2,
        scheduled_at TIMESTAMP NOT NULL DEFAULT NOW(),
        sent_at TIMESTAMP,
        last_error TEXT,
        skip_reason TEXT,
        created_at TIMESTAMP DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS wa_autoreply_log (
        phone TEXT PRIMARY KEY,
        last_sent_at TIMESTAMPTZ NOT NULL,
        lang TEXT NOT NULL
      );
      ALTER TABLE wa_autoreply_log ENABLE ROW LEVEL SECURITY;

      CREATE TABLE IF NOT EXISTS wa_opt_outs (
        id SERIAL PRIMARY KEY,
        phone TEXT NOT NULL UNIQUE,
        created_at TIMESTAMP DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS specialist_reminders (
        id SERIAL PRIMARY KEY,
        specialist_id INTEGER NOT NULL,
        claim_request_id INTEGER,
        phone TEXT NOT NULL,
        reminder_type TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'queued',
        message_text TEXT NOT NULL,
        dedupe_key TEXT,
        scheduled_at TIMESTAMP NOT NULL DEFAULT NOW(),
        sending_started_at TIMESTAMP,
        sent_at TIMESTAMP,
        last_error TEXT,
        skip_reason TEXT,
        assistbot_message_id TEXT,
        created_at TIMESTAMP NOT NULL DEFAULT NOW()
      );
      ALTER TABLE specialist_reminders ADD COLUMN IF NOT EXISTS dedupe_key TEXT;
      ALTER TABLE specialist_reminders ADD COLUMN IF NOT EXISTS claim_request_id INTEGER;
      ALTER TABLE specialist_reminders ADD COLUMN IF NOT EXISTS scheduled_at TIMESTAMP NOT NULL DEFAULT NOW();
      ALTER TABLE specialist_reminders ADD COLUMN IF NOT EXISTS sending_started_at TIMESTAMP;
      CREATE UNIQUE INDEX IF NOT EXISTS specialist_reminders_dedupe_key_uniq ON specialist_reminders (dedupe_key);
      CREATE UNIQUE INDEX IF NOT EXISTS specialist_reminders_claim_request_uniq
        ON specialist_reminders (claim_request_id) WHERE claim_request_id IS NOT NULL;

      CREATE TABLE IF NOT EXISTS altegio_client_history (
        id serial PRIMARY KEY,
        specialist_id integer NOT NULL,
        altegio_client_id integer NOT NULL,
        first_appointment_at timestamp NOT NULL,
        first_altegio_appointment_id integer NOT NULL,
        updated_at timestamp NOT NULL DEFAULT now()
      );
      CREATE UNIQUE INDEX IF NOT EXISTS altegio_client_history_specialist_client_uniq
        ON altegio_client_history (specialist_id, altegio_client_id);

      ALTER TABLE wa_messages ADD COLUMN IF NOT EXISTS assistbot_message_id TEXT;
      ALTER TABLE wa_messages ADD COLUMN IF NOT EXISTS dedupe_key TEXT;
      ALTER TABLE wa_messages ADD COLUMN IF NOT EXISTS priority INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE wa_messages ADD COLUMN IF NOT EXISTS deadline TIMESTAMP;
      ALTER TABLE wa_messages ADD COLUMN IF NOT EXISTS sending_started_at TIMESTAMP;
      ALTER TABLE wa_messages ADD COLUMN IF NOT EXISTS delivery_status TEXT;
      ALTER TABLE wa_messages ADD COLUMN IF NOT EXISTS delivery_received_at TIMESTAMP;
      ALTER TABLE wa_messages ADD COLUMN IF NOT EXISTS delivery_raw TEXT;

      ALTER TABLE bookings ADD COLUMN IF NOT EXISTS booking_source text;
      ALTER TABLE bookings ADD COLUMN IF NOT EXISTS invalid_phone boolean DEFAULT false;
      ALTER TABLE bookings ADD COLUMN IF NOT EXISTS visit_confirmation_eligible boolean NOT NULL DEFAULT false;
      ALTER TABLE bookings ADD COLUMN IF NOT EXISTS manual_presence_version integer;
      ALTER TABLE bookings ADD COLUMN IF NOT EXISTS duration_minutes integer;
      CREATE TABLE IF NOT EXISTS manual_presence_sessions (
        token text PRIMARY KEY,
        booking_id integer NOT NULL REFERENCES bookings(id) ON DELETE CASCADE,
        data jsonb NOT NULL
      );
      ALTER TABLE manual_presence_sessions ENABLE ROW LEVEL SECURITY;
      REVOKE ALL ON TABLE manual_presence_sessions FROM PUBLIC;
      DO $$
      BEGIN
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
          REVOKE ALL ON TABLE manual_presence_sessions FROM anon;
        END IF;
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
          REVOKE ALL ON TABLE manual_presence_sessions FROM authenticated;
        END IF;
      END $$;
      ALTER TABLE bookings ADD COLUMN IF NOT EXISTS visit_confirmation_token text;
      ALTER TABLE bookings ADD COLUMN IF NOT EXISTS visit_confirmation_status text;
      ALTER TABLE bookings ADD COLUMN IF NOT EXISTS visit_confirmation_sent_at timestamp;
      ALTER TABLE bookings ADD COLUMN IF NOT EXISTS visit_confirmation_responded_at timestamp;
      ALTER TABLE bookings ADD COLUMN IF NOT EXISTS visit_confirmation_expires_at timestamp;
      ALTER TABLE bookings ADD COLUMN IF NOT EXISTS price integer;
      ALTER TABLE bookings ADD COLUMN IF NOT EXISTS customer_email text;

      CREATE TABLE IF NOT EXISTS specialist_visit_confirmation_decisions (
        id SERIAL PRIMARY KEY,
        specialist_id INTEGER,
        booking_id INTEGER,
        decision TEXT NOT NULL,
        reason TEXT NOT NULL,
        classifier_version TEXT NOT NULL,
        candidate_count INTEGER NOT NULL DEFAULT 0,
        created_at TIMESTAMP NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS specialist_visit_confirmation_decisions_created_idx
        ON specialist_visit_confirmation_decisions (created_at DESC);

      CREATE TABLE IF NOT EXISTS locations (
        id SERIAL PRIMARY KEY,
        name TEXT NOT NULL,
        lat REAL NOT NULL,
        lng REAL NOT NULL,
        radius INTEGER NOT NULL DEFAULT 150,
        city TEXT,
        address TEXT,
        created_at TIMESTAMP DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS specialist_locations (
        id SERIAL PRIMARY KEY,
        specialist_id INTEGER NOT NULL,
        location_id INTEGER NOT NULL,
        created_at TIMESTAMP DEFAULT NOW()
      );

      CREATE TABLE IF NOT EXISTS review_geodata (
        id SERIAL PRIMARY KEY,
        review_id INTEGER NOT NULL,
        booking_id INTEGER NOT NULL,
        lat REAL,
        lng REAL,
        distance_meters REAL,
        geo_status TEXT NOT NULL DEFAULT 'no_permission',
        geo_weight REAL NOT NULL DEFAULT 0.5,
        text_weight REAL NOT NULL DEFAULT 1.0,
        text_weight_reason TEXT,
        location_id INTEGER,
        ip_address TEXT,
        captured_at TIMESTAMP DEFAULT NOW(),
        created_at TIMESTAMP DEFAULT NOW()
      );
      ALTER TABLE review_geodata ADD COLUMN IF NOT EXISTS text_weight REAL NOT NULL DEFAULT 1.0;
      ALTER TABLE review_geodata ADD COLUMN IF NOT EXISTS text_weight_reason TEXT;
      ALTER TABLE review_geodata ADD COLUMN IF NOT EXISTS new_weight REAL NOT NULL DEFAULT 1.0;
      ALTER TABLE review_geodata ADD COLUMN IF NOT EXISTS repeat_weight REAL NOT NULL DEFAULT 1.0;
      ALTER TABLE review_geodata ADD COLUMN IF NOT EXISTS final_weight REAL NOT NULL DEFAULT 1.0;
      ALTER TABLE review_geodata ADD COLUMN IF NOT EXISTS review_source TEXT NOT NULL DEFAULT 'manual';

      INSERT INTO app_config (key, value) VALUES ('WA_SENDING_ENABLED', 'true') ON CONFLICT (key) DO NOTHING;
      INSERT INTO app_config (key, value) VALUES ('WA_WARMUP_START_DATE', '') ON CONFLICT (key) DO NOTHING;
      INSERT INTO app_config (key, value) VALUES ('WA_DAILY_LIMIT', '35') ON CONFLICT (key) DO NOTHING;
      INSERT INTO app_config (key, value) VALUES ('WA_PRIORITY_DAILY_LIMIT', '10') ON CONFLICT (key) DO NOTHING;
      INSERT INTO app_config (key, value) VALUES ('WA_HARD_DAILY_LIMIT', '40') ON CONFLICT (key) DO NOTHING;
    `);

    // Backfill dedupe_key for existing wa_messages and create unique index
    await pool.query(`
      UPDATE wa_messages SET dedupe_key = CONCAT(message_type, '_', booking_id, '_', id)
      WHERE dedupe_key IS NULL;
      CREATE UNIQUE INDEX IF NOT EXISTS wa_messages_dedupe_key_idx ON wa_messages (dedupe_key) WHERE dedupe_key IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_bookings_specialist_altegio_client_time
        ON bookings (specialist_id, altegio_client_id, appointment_time, id)
        WHERE booking_source = 'altegio' AND altegio_client_id IS NOT NULL;
      CREATE UNIQUE INDEX IF NOT EXISTS bookings_altegio_appointment_id_unique
        ON bookings (altegio_appointment_id)
        WHERE altegio_appointment_id IS NOT NULL;
    `);
    // Never let an old production session block the new deployment from
    // opening its port. These indexes are retried on every startup.
    const indexClient = await pool.connect();
    try {
      await indexClient.query(`SET statement_timeout = '20s'`);
      const indexStatements = [
        `CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS bookings_visit_confirmation_token_unique
           ON bookings (visit_confirmation_token)
           WHERE visit_confirmation_token IS NOT NULL`,
        `CREATE INDEX CONCURRENTLY IF NOT EXISTS bookings_visit_confirmation_candidates_idx
           ON bookings (appointment_time, id)
           WHERE booking_source = 'specialist_manual'
             AND visit_confirmation_eligible = true
             AND visit_confirmation_status IS NULL`,
      ];
      for (const statement of indexStatements) {
        try {
          await indexClient.query(statement);
        } catch (indexError) {
          console.warn("[STARTUP] Deferred visit-confirmation index creation:", indexError);
        }
      }
    } finally {
      try {
        await indexClient.query(`RESET statement_timeout`);
      } finally {
        indexClient.release();
      }
    }

    // A locally-earliest row is not proof of a real first visit unless the
    // specialist's complete Altegio history has been backfilled. Existing
    // installs therefore fail closed until the history worker confirms coverage.
    const newClientBackfill = await pool.query(`
      UPDATE bookings b
      SET
        first_visit_status = CASE
          WHEN s.altegio_history_status = 'ready' THEN b.first_visit_status
          ELSE 'unknown'
        END,
        is_new_client = CASE
          WHEN s.altegio_history_status = 'ready' THEN b.first_visit_status = 'confirmed_new'
          ELSE false
        END
      FROM specialists s
      WHERE b.specialist_id = s.id
        AND b.booking_source = 'altegio'
        AND (
          (s.altegio_history_status <> 'ready' AND (b.first_visit_status <> 'unknown' OR b.is_new_client = true))
          OR (s.altegio_history_status = 'ready' AND b.is_new_client IS DISTINCT FROM (b.first_visit_status = 'confirmed_new'))
        )
    `);
    if ((newClientBackfill.rowCount || 0) > 0) {
      console.log(`[STARTUP] Fail-closed first-visit reconciliation on ${newClientBackfill.rowCount} Altegio bookings`);
    }

    const downgradedUnknownPriority = await pool.query(`
      UPDATE wa_messages wm
      SET priority = 0
      FROM bookings b
      WHERE wm.booking_id = b.id
        AND wm.status = 'queued'
        AND wm.message_type = 'primary'
        AND wm.priority >= 100
        AND b.first_visit_status <> 'confirmed_new'
      RETURNING wm.id
    `);
    if ((downgradedUnknownPriority.rowCount || 0) > 0) {
      console.log(`[STARTUP] Downgraded ${downgradedUnknownPriority.rowCount} unconfirmed queued priority messages`);
    }

    await pool.query(`
      UPDATE bookings SET status = 'scheduled' WHERE status IN ('pending', 'confirmed');
    `);

    await pool.query(`
      UPDATE bookings SET visit_trust_weight = 1.0 WHERE visit_trust_weight IS NULL AND payment_status = 'paid';
      UPDATE bookings SET visit_trust_weight = 0 WHERE visit_trust_weight IS NULL AND payment_status = 'refunded';
      UPDATE bookings SET visit_trust_weight = 0 WHERE visit_trust_weight IS NULL AND not_completed_at IS NOT NULL;
      UPDATE bookings SET visit_trust_weight = 0.65 WHERE visit_trust_weight IS NULL AND status = 'completed' AND payment_status = 'unpaid';
    `);

    const antifraudResult = await pool.query(`
      UPDATE bookings b SET visit_trust_weight = 0
      FROM specialists s
      WHERE b.specialist_id = s.id
        AND b.booking_source = 'specialist_manual'
        AND s.altegio_staff_id IS NOT NULL
        AND b.visit_trust_weight > 0
        AND b.created_at >= (
          SELECT MIN(a.created_at) FROM bookings a
          WHERE a.specialist_id = b.specialist_id
            AND a.booking_source = 'altegio'
        )
      RETURNING b.specialist_id
    `);
    if (antifraudResult.rowCount && antifraudResult.rowCount > 0) {
      const affectedSpecIds = [...new Set(antifraudResult.rows.map((r: any) => r.specialist_id))];
      console.log(`[ANTIFRAUD] Zeroed trustWeight for ${antifraudResult.rowCount} manual bookings across ${affectedSpecIds.length} specialists: ${affectedSpecIds.join(',')}`);
    }

    await pool.query(`
      UPDATE specialists SET city = 'Астана' WHERE altegio_company_id IN (28196, 86692) AND city = 'Алматы';
      UPDATE specialists SET city = 'Караганда' WHERE altegio_company_id = 64381 AND city = 'Алматы';
    `);

    const STAFF_ALIASES: Array<{ primaryStaffId: number; primaryCompanyId: number; dupeStaffId: number; dupeCompanyId: number }> = [
      { primaryStaffId: 57457, primaryCompanyId: 37245, dupeStaffId: 1394519, dupeCompanyId: 469919 },
      { primaryStaffId: 57457, primaryCompanyId: 37245, dupeStaffId: 2194088, dupeCompanyId: 766817 },
      { primaryStaffId: 2668558, primaryCompanyId: 37245, dupeStaffId: 2668559, dupeCompanyId: 766817 },
    ];
    for (const alias of STAFF_ALIASES) {
      const primary = await pool.query(
        `SELECT id FROM specialists WHERE altegio_staff_id = $1 AND altegio_company_id = $2 LIMIT 1`,
        [alias.primaryStaffId, alias.primaryCompanyId]
      );
      const dupe = await pool.query(
        `SELECT id FROM specialists WHERE altegio_staff_id = $1 AND altegio_company_id = $2 AND is_active = true LIMIT 1`,
        [alias.dupeStaffId, alias.dupeCompanyId]
      );
      if (primary.rows.length > 0 && dupe.rows.length > 0) {
        const primaryId = primary.rows[0].id;
        const dupeId = dupe.rows[0].id;
        await pool.query(`UPDATE bookings SET specialist_id = $1 WHERE specialist_id = $2`, [primaryId, dupeId]);
        await pool.query(`UPDATE magic_links SET specialist_id = $1 WHERE specialist_id = $2`, [primaryId, dupeId]);
        await pool.query(`UPDATE wa_messages SET specialist_id = $1 WHERE specialist_id = $2`, [primaryId, dupeId]);
        await pool.query(`UPDATE specialists SET is_active = false WHERE id = $1`, [dupeId]);
        console.log(`[STARTUP] Merged duplicate specialist id=${dupeId} (staff=${alias.dupeStaffId}) → primary id=${primaryId} (staff=${alias.primaryStaffId})`);
      }
    }

    await pool.query(`
      ALTER TABLE specialists ADD COLUMN IF NOT EXISTS slug text;
      ALTER TABLE specialists ADD COLUMN IF NOT EXISTS work_address text;
      ALTER TABLE specialists ADD COLUMN IF NOT EXISTS work_lat real;
      ALTER TABLE specialists ADD COLUMN IF NOT EXISTS work_lng real;
      ALTER TABLE specialists ADD COLUMN IF NOT EXISTS work_location_updated_at timestamp;
      ALTER TABLE magic_links ADD COLUMN IF NOT EXISTS short_code integer;
    `);

    // Generate slugs for specialists that don't have one
    const specsWithoutSlug = await pool.query(`SELECT id, name, category FROM specialists WHERE slug IS NULL`);
    for (const spec of specsWithoutSlug.rows) {
      const slug = generateSpecialistSlug(spec.name, spec.category);
      // Ensure uniqueness by appending id if needed
      const existing = await pool.query(`SELECT id FROM specialists WHERE slug = $1 AND id != $2`, [slug, spec.id]);
      const finalSlug = existing.rows.length > 0 ? `${slug}${spec.id}` : slug;
      await pool.query(`UPDATE specialists SET slug = $1 WHERE id = $2`, [finalSlug, spec.id]);
    }
    if (specsWithoutSlug.rows.length > 0) {
      console.log(`[STARTUP] Generated slugs for ${specsWithoutSlug.rows.length} specialists`);
    }

    console.log("[STARTUP] Auto-migrations complete");
  } catch (err) {
    console.error("[STARTUP] Auto-migration error (non-fatal):", err);
  }

  try { await pool.query(scoreSchema); }
  catch { console.error('[WA_AUTOREPLY] score storage unavailable'); }

  // Keep the enquiry migration outside the legacy multi-statement migration.
  // Every lock and statement wait is bounded; on contention we continue startup
  // and the enquiry routes fail closed until a later startup can finish it.
  const enquiryMigrationClient = await pool.connect();
  try {
    await enquiryMigrationClient.query("BEGIN");
    await enquiryMigrationClient.query("SET LOCAL lock_timeout = '1500ms'");
    await enquiryMigrationClient.query("SET LOCAL statement_timeout = '5000ms'");
    await enquiryMigrationClient.query(`
      ALTER TABLE bookings ADD COLUMN IF NOT EXISTS visit_confirmation_postponed_at timestamp;
      ALTER TABLE bookings ADD COLUMN IF NOT EXISTS visit_confirmation_postponed_for timestamp;
      CREATE TABLE IF NOT EXISTS whatsapp_enquiries (
        id SERIAL PRIMARY KEY,
        specialist_id INTEGER NOT NULL REFERENCES specialists(id),
        code_hash TEXT NOT NULL UNIQUE,
        requester_hash TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'issued',
        sender_phone TEXT,
        incoming_message_id TEXT,
        booking_id INTEGER REFERENCES bookings(id),
        timer_started_at TIMESTAMP,
        confirmation_due_at TIMESTAMP,
        issued_at TIMESTAMP NOT NULL DEFAULT NOW(),
        code_expires_at TIMESTAMP NOT NULL,
        is_admin_test BOOLEAN NOT NULL DEFAULT false,
        admin_user_id TEXT,
        test_delay_seconds INTEGER,
        connected_recipient_phone TEXT,
        created_at TIMESTAMP NOT NULL DEFAULT NOW()
      );
      ALTER TABLE whatsapp_enquiries ADD COLUMN IF NOT EXISTS is_admin_test BOOLEAN NOT NULL DEFAULT false;
      ALTER TABLE whatsapp_enquiries ADD COLUMN IF NOT EXISTS admin_user_id TEXT;
      ALTER TABLE whatsapp_enquiries ADD COLUMN IF NOT EXISTS test_delay_seconds INTEGER;
      ALTER TABLE whatsapp_enquiries ADD COLUMN IF NOT EXISTS connected_recipient_phone TEXT;
      CREATE UNIQUE INDEX IF NOT EXISTS whatsapp_enquiries_incoming_message_unique
        ON whatsapp_enquiries (incoming_message_id) WHERE incoming_message_id IS NOT NULL;
      CREATE UNIQUE INDEX IF NOT EXISTS whatsapp_enquiries_booking_unique
        ON whatsapp_enquiries (booking_id) WHERE booking_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS whatsapp_enquiries_issue_rate_idx
        ON whatsapp_enquiries (issued_at, specialist_id, requester_hash);
      CREATE INDEX IF NOT EXISTS whatsapp_enquiries_sender_rate_idx
        ON whatsapp_enquiries (sender_phone, timer_started_at) WHERE sender_phone IS NOT NULL;
    `);
    await enquiryMigrationClient.query("COMMIT");
    console.log("[STARTUP] WhatsApp enquiry schema ready");
  } catch (enquiryMigrationError) {
    await enquiryMigrationClient.query("ROLLBACK").catch(() => undefined);
    console.error("[STARTUP] WhatsApp enquiry migration deferred (bounded):", enquiryMigrationError);
  } finally {
    enquiryMigrationClient.release();
  }

  // AssistBot connection requests are intentionally persisted separately from
  // the account token used for outbound messages.  Keep this additive migration
  // bounded so a locked external/Supabase database cannot hold startup
  // indefinitely; routes fail closed until a later startup completes it.
  const assistbotConnectionMigrationClient = await pool.connect();
  try {
    await assistbotConnectionMigrationClient.query("BEGIN");
    await assistbotConnectionMigrationClient.query("SET LOCAL lock_timeout = '1500ms'");
    await assistbotConnectionMigrationClient.query("SET LOCAL statement_timeout = '5000ms'");
    await assistbotConnectionMigrationClient.query(`
      CREATE TABLE IF NOT EXISTS assistbot_connection_requests (
        id SERIAL PRIMARY KEY,
        specialist_id INTEGER NOT NULL REFERENCES specialists(id),
        owner_user_id UUID NOT NULL REFERENCES users(id),
        normalized_phone TEXT NOT NULL,
        provider_login TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending_partner_configuration',
        provider_order_id INTEGER,
        error_code TEXT,
        error_message TEXT,
        consent_scope TEXT NOT NULL,
        consent_version TEXT NOT NULL,
        consented_at TIMESTAMP NOT NULL DEFAULT NOW(),
        submitted_at TIMESTAMP,
        superseded_at TIMESTAMP,
        created_at TIMESTAMP NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMP NOT NULL DEFAULT NOW()
      );
      ALTER TABLE assistbot_connection_requests
        ADD COLUMN IF NOT EXISTS owner_user_id UUID;
      ALTER TABLE assistbot_connection_requests
        ADD COLUMN IF NOT EXISTS provider_login TEXT;
      ALTER TABLE assistbot_connection_requests
        ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'pending_partner_configuration';
      ALTER TABLE assistbot_connection_requests
        ADD COLUMN IF NOT EXISTS provider_order_id INTEGER;
      ALTER TABLE assistbot_connection_requests
        ADD COLUMN IF NOT EXISTS error_code TEXT;
      ALTER TABLE assistbot_connection_requests
        ADD COLUMN IF NOT EXISTS error_message TEXT;
      ALTER TABLE assistbot_connection_requests
        ADD COLUMN IF NOT EXISTS consent_scope TEXT;
      ALTER TABLE assistbot_connection_requests
        ADD COLUMN IF NOT EXISTS consent_version TEXT;
      ALTER TABLE assistbot_connection_requests
        ADD COLUMN IF NOT EXISTS consented_at TIMESTAMP;
      ALTER TABLE assistbot_connection_requests
        ADD COLUMN IF NOT EXISTS submitted_at TIMESTAMP;
      ALTER TABLE assistbot_connection_requests
        ADD COLUMN IF NOT EXISTS superseded_at TIMESTAMP;
      ALTER TABLE assistbot_connection_requests
        ADD COLUMN IF NOT EXISTS created_at TIMESTAMP NOT NULL DEFAULT NOW();
      ALTER TABLE assistbot_connection_requests
        ADD COLUMN IF NOT EXISTS updated_at TIMESTAMP NOT NULL DEFAULT NOW();
      DO $$
      BEGIN
        IF NOT EXISTS (
          SELECT 1 FROM pg_constraint
           WHERE conname = 'assistbot_connection_requests_specialist_fk'
        ) THEN
          ALTER TABLE assistbot_connection_requests
            ADD CONSTRAINT assistbot_connection_requests_specialist_fk
            FOREIGN KEY (specialist_id) REFERENCES specialists(id);
        END IF;
        IF NOT EXISTS (
          SELECT 1 FROM pg_constraint
           WHERE conname = 'assistbot_connection_requests_owner_fk'
        ) THEN
          ALTER TABLE assistbot_connection_requests
            ADD CONSTRAINT assistbot_connection_requests_owner_fk
            FOREIGN KEY (owner_user_id) REFERENCES users(id);
        END IF;
      END $$;
      CREATE UNIQUE INDEX IF NOT EXISTS assistbot_connection_requests_specialist_phone_uniq
        ON assistbot_connection_requests (specialist_id, normalized_phone)
        WHERE status <> 'superseded';
      CREATE UNIQUE INDEX IF NOT EXISTS assistbot_connection_requests_owner_phone_uniq
        ON assistbot_connection_requests (owner_user_id, normalized_phone)
        WHERE status <> 'superseded';
      CREATE UNIQUE INDEX IF NOT EXISTS assistbot_connection_requests_phone_uniq
        ON assistbot_connection_requests (normalized_phone)
        WHERE status <> 'superseded';
      CREATE UNIQUE INDEX IF NOT EXISTS assistbot_connection_requests_login_uniq
        ON assistbot_connection_requests (provider_login)
        WHERE status <> 'superseded';
      CREATE INDEX IF NOT EXISTS assistbot_connection_requests_status_idx
        ON assistbot_connection_requests (status, updated_at DESC);
      -- A crashed worker can leave a row in submitting forever. Treat it as
      -- an unknown provider outcome; never repost it automatically.
      UPDATE assistbot_connection_requests
         SET status = 'submission_unknown',
             error_code = 'stale_submitting',
             error_message = 'Отправка прервалась; результат нужно проверить вручную',
             updated_at = NOW()
       WHERE status = 'submitting'
         AND updated_at < NOW() - INTERVAL '10 minutes';
    `);
    await assistbotConnectionMigrationClient.query("COMMIT");
    console.log("[STARTUP] AssistBot connection request schema ready");
  } catch (assistbotConnectionMigrationError) {
    await assistbotConnectionMigrationClient.query("ROLLBACK").catch(() => undefined);
    console.error("[STARTUP] AssistBot connection request migration deferred (bounded):", assistbotConnectionMigrationError);
  } finally {
    assistbotConnectionMigrationClient.release();
  }

  // Keep incident recovery isolated from the legacy migration block above:
  // an unrelated old migration failure must not prevent this repair.
  const repairClient = await pool.connect();
  try {
    await repairClient.query("BEGIN");
    await repairClient.query(`
      CREATE TABLE IF NOT EXISTS app_one_time_repairs (
        repair_key text PRIMARY KEY,
        applied_at timestamp NOT NULL DEFAULT NOW()
      )
    `);
    const alreadyRepaired = await repairClient.query(`
      SELECT 1
      FROM app_one_time_repairs
      WHERE repair_key = 'accidental_admin_claim_james_20260905_v3'
    `);
    if (alreadyRepaired.rowCount === 0) {
      const target = await repairClient.query(`
        SELECT id, owner_user_id
        FROM specialists
        WHERE id = 92
          AND name = 'James'
          AND owner_user_id IS NOT NULL
        FOR UPDATE
      `);
      if (target.rowCount === 1) {
        const ownerUserId = target.rows[0].owner_user_id;
        const restoredAdmin = await repairClient.query(`
          UPDATE users
          SET role = 'admin', specialist_id = NULL
          WHERE id::text = $1::text
          RETURNING id
        `, [ownerUserId]);
        const releasedProfile = await repairClient.query(`
          UPDATE specialists
          SET owner_user_id = NULL
          WHERE id = 92
          RETURNING id
        `);
        const reopenedClaim = await repairClient.query(`
          UPDATE claim_requests
          SET token_used_at = NULL
          WHERE id = (
            SELECT id
            FROM claim_requests
            WHERE specialist_id = 92
              AND token_used_at IS NOT NULL
            ORDER BY id DESC
            LIMIT 1
          )
          RETURNING id
        `);
        if (
          restoredAdmin.rowCount !== 1
          || releasedProfile.rowCount !== 1
          || reopenedClaim.rowCount !== 1
        ) {
          throw new Error(
            `[STARTUP] James claim recovery incomplete: admins=${restoredAdmin.rowCount}, profiles=${releasedProfile.rowCount}, claims=${reopenedClaim.rowCount}`,
          );
        }
        console.log("[STARTUP] Recovered accidental James claim from admin session");
      }
      await repairClient.query(`
        INSERT INTO app_one_time_repairs (repair_key)
        VALUES ('accidental_admin_claim_james_20260905_v3')
      `);
    }
    await repairClient.query("COMMIT");
  } catch (repairError) {
    await repairClient.query("ROLLBACK");
    console.error("[STARTUP] James claim recovery failed:", repairError);
  } finally {
    repairClient.release();
  }

  const visitConfirmationSchema = await pool.query(`
    SELECT
      (
        SELECT COUNT(*)::int
        FROM information_schema.columns
        WHERE table_schema = 'public'
          AND table_name = 'bookings'
          AND column_name IN (
            'visit_confirmation_eligible',
            'visit_confirmation_token',
            'visit_confirmation_status',
            'visit_confirmation_sent_at',
            'visit_confirmation_responded_at',
            'visit_confirmation_expires_at'
          )
      ) AS column_count,
      (
        SELECT COUNT(*)::int
        FROM pg_index i
        JOIN pg_class c ON c.oid = i.indexrelid
        WHERE c.relname IN (
          'bookings_visit_confirmation_token_unique',
          'bookings_visit_confirmation_candidates_idx'
        )
          AND i.indisvalid = true
      ) AS valid_index_count
  `);
  const confirmationSchemaState = visitConfirmationSchema.rows[0];
  if (Number(confirmationSchemaState?.column_count) !== 6) {
    throw new Error(
      `[STARTUP] Visit confirmation schema is incomplete: columns=${confirmationSchemaState?.column_count}, validIndexes=${confirmationSchemaState?.valid_index_count}`,
    );
  }
  if (Number(confirmationSchemaState?.valid_index_count) !== 2) {
    console.warn(
      `[STARTUP] Visit confirmation indexes are still pending: validIndexes=${confirmationSchemaState?.valid_index_count}/2`,
    );
  }

  // Before routes and the first city snapshot. Only changed rows are written.
  await runRatingWindowMigration(db, `ALTER TABLE specialists ADD COLUMN IF NOT EXISTS trusted_reviews_total integer NOT NULL DEFAULT 0`);

  await prepareMasterAccess(pool, process.env.NODE_ENV === "production");
  try {
    await pool.query(metaSchema);
    const cleanup = () => purgeMeta(pool).catch(()=>console.error('[WA_META] Очистка не выполнена'));
    void cleanup();
    setInterval(cleanup, 86400000).unref();
    if (waProvider()==='cloud') {
      void drainMeta();
      setInterval(()=>void drainMeta(), 60000).unref();
    }
  } catch {
    console.error('[WA_META] Ошибка подготовки хранилища webhook');
    cloud.storageUnavailable();
  }
  if (cloud.blocked()) console.error('[WA_PROVIDER]',cloud.blocked());
  await registerRoutes(httpServer, app);
  
  // Finalize any pending reviews at startup (fixes reviews that missed lazy finalization)
  try {
    console.log("[STARTUP] Running pending reviews finalization...");
    await storage.checkAndFinalizeReviews();
    console.log("[STARTUP] Pending reviews finalization complete");
  } catch (err) {
    console.error("[STARTUP] Error finalizing pending reviews:", err);
  }

  const TRANSITION_INTERVAL_MS = 5 * 60 * 1000;
  const NOT_COMPLETED_HOURS = 24;
  const PAYMENT_PENDING_TIMEOUT_HOURS = 24;

  async function transitionScheduledToReady() {
    try {
      const now = new Date();
      const result = await pool.query(
        `UPDATE bookings
         SET status = 'ready_to_complete', ready_to_complete_at = NOW()
         WHERE status = 'scheduled'
           AND appointment_time <= $1
         RETURNING id, appointment_time`,
        [now]
      );
      if (result.rows.length > 0) {
        for (const row of result.rows) {
          console.log(`[VISIT_STATUS_AUTO] booking=${row.id} status=ready_to_complete reason=visit_time_passed appointmentTime=${row.appointment_time}`);
        }
        console.log(`[VISIT_STATUS_AUTO] transitioned ${result.rows.length} bookings to ready_to_complete`);
      }
    } catch (err) {
      console.error("[VISIT_STATUS_AUTO] transitionScheduledToReady error:", err);
    }
  }

  async function flagNotCompletedBookings() {
    try {
      const cutoff = new Date(Date.now() - NOT_COMPLETED_HOURS * 60 * 60 * 1000);
      const result = await pool.query(
        `UPDATE bookings
         SET not_completed_at = NOW(), visit_trust_weight = 0
         WHERE status = 'ready_to_complete'
           AND not_completed_at IS NULL
           AND appointment_time <= $1
           -- The client may still answer the visit question; don't kill the review.
           AND NOT (visit_confirmation_status = 'pending'
                    AND COALESCE(visit_confirmation_expires_at > NOW(), false))
         RETURNING id, appointment_time`,
        [cutoff]
      );
      if (result.rows.length > 0) {
        for (const row of result.rows) {
          console.log(`[NOT_COMPLETED_FLAGGED] booking=${row.id} appointmentTime=${row.appointment_time} trustWeight=0`);
        }
        console.log(`[VISIT_STATUS_AUTO] flagged ${result.rows.length} bookings as not_completed`);
      }
    } catch (err) {
      console.error("[VISIT_STATUS_AUTO] flagNotCompletedBookings error:", err);
    }
  }

  async function transitionPaymentPendingToCompleted() {
    try {
      const cutoff = new Date(Date.now() - PAYMENT_PENDING_TIMEOUT_HOURS * 60 * 60 * 1000);
      const result = await pool.query(
        `UPDATE bookings
         SET status = 'completed', visit_trust_weight = COALESCE(visit_trust_weight, 0.65)
         WHERE status IN ('payment_pending', 'payment_requested')
           AND payment_requested_at IS NOT NULL
           AND payment_requested_at <= $1
         RETURNING id, payment_requested_at, payment_status`,
        [cutoff]
      );
      if (result.rows.length > 0) {
        for (const row of result.rows) {
          console.log(`[VISIT_STATUS_AUTO] booking=${row.id} status=completed reason=payment_pending_timeout paymentStatus=${row.payment_status} paymentRequestedAt=${row.payment_requested_at}`);
          try {
            const booking = await storage.getBooking(row.id);
            if (booking) {
              await tryCreateMagicLinkForCompletedVisit(row.id, "payment_timeout");
            }
          } catch (mlErr) {
            console.error(`[VISIT_STATUS_AUTO] magic link creation failed for booking ${row.id}:`, mlErr);
          }
        }
        console.log(`[VISIT_STATUS_AUTO] transitioned ${result.rows.length} payment_pending bookings to completed (24h timeout)`);
      }
    } catch (err) {
      console.error("[VISIT_STATUS_AUTO] transitionPaymentPendingToCompleted error:", err);
    }
  }

  try {
    const staleSkipped = await pool.query(
      `UPDATE wa_messages SET status = 'skipped', skip_reason = 'stale_on_deploy' WHERE status = 'queued' AND scheduled_at < NOW() - INTERVAL '48 hours' RETURNING id`
    );
    if (staleSkipped.rows.length > 0) {
      console.log(`[WA_CLEANUP] Skipped ${staleSkipped.rows.length} stale queued messages on startup (older than 48h)`);
    }
    const stuckReset = await pool.query(
      `UPDATE wa_messages SET status = 'queued' WHERE status = 'sending' RETURNING id`
    );

    const legacyReminderCleanup = await pool.query(
      `UPDATE specialist_reminders
       SET status = 'skipped',
           skip_reason = 'legacy_inflight_not_requeued',
           sending_started_at = NULL
       WHERE status IN ('queued', 'sending')
         AND NULLIF(BTRIM(message_text), '') IS NULL
       RETURNING id`
    );
    const stuckReminderReset = await pool.query(
      `UPDATE specialist_reminders
       SET status = 'queued', sending_started_at = NULL
       WHERE status = 'sending' AND reminder_type <> 'claim_invite'
         AND NULLIF(BTRIM(message_text), '') IS NOT NULL
         AND COALESCE(sending_started_at, created_at) < NOW() - INTERVAL '10 minutes'
       RETURNING id`
    );
    // Never automatically replay a possibly accepted invitation after a restart.
    await recoverInterruptedInvites(pool);
    const pendingFix = await pool.query(
      `UPDATE bookings SET status = 'scheduled' WHERE status = 'pending' RETURNING id`
    );
    if (pendingFix.rows.length > 0) {
      console.log(`[FIX] Migrated ${pendingFix.rows.length} bookings from 'pending' to 'scheduled': ${pendingFix.rows.map((r: any) => r.id).join(', ')}`);
    }
  } catch (err) {
    console.error("[FIX] Error migrating pending bookings:", err);
  }

  const waStartupSettings = await getWaSettings();
  const waQueuedCount = await pool.query(`SELECT COUNT(*) FROM wa_messages WHERE status = 'queued'`);
  const queuedNum = parseInt(waQueuedCount.rows[0]?.count || "0", 10);
  if (!waStartupSettings.enabled) {
    console.warn(`[STARTUP] ⚠️ WARNING: WhatsApp sending is DISABLED! ${queuedNum} messages stuck in queue. Enable via admin panel or set WA_SENDING_ENABLED=true in app_config.`);
  } else {
    console.log(`[STARTUP] WhatsApp sending: ON, queued: ${queuedNum}, warmup: ${waStartupSettings.warmupStartDate}, limit: ${waStartupSettings.dailyLimit}`);
  }

  await transitionScheduledToReady();
  await runVisitConfirmationScan().catch(err => {
    console.error("[VISIT_CONFIRMATION_SCAN] startup error:", err);
  });
  await flagNotCompletedBookings();
  await transitionPaymentPendingToCompleted();
  let nextSyncAt = Date.now();
  let transitionRunning = false;
  setInterval(() => withDbSource("booking_transitions", async () => {
    if (transitionRunning) return;
    transitionRunning = true;
    try {
    await transitionScheduledToReady();
    await runVisitConfirmationScan().catch(err => {
      console.error("[VISIT_CONFIRMATION_SCAN] periodic error:", err);
    });
    await flagNotCompletedBookings();
    await transitionPaymentPendingToCompleted();
    if (Date.now() >= nextSyncAt) {
      nextSyncAt = nextAltegioSyncAt(Date.now());
      try {
        if (await isAltegioConfigured()) {
          const result = await syncUpcomingAppointments({
            onCompleted: (bookingId, altegioInfo) => tryCreateMagicLinkForCompletedVisit(bookingId, 'altegio_sync_periodic', altegioInfo ? { altegioStaffId: altegioInfo.staffId, altegioCompanyId: altegioInfo.companyId } : undefined),
          });
          if (result.updated > 0 || result.imported > 0) {
            console.log(`[PERIODIC_SYNC] Altegio sync: ${result.imported} imported, ${result.updated} updated, ${result.skipped} skipped`);
          }
        }
      } catch (err) {
        console.error("[PERIODIC_SYNC] Altegio sync error:", err);
      }
    }
    } finally { transitionRunning = false; }
  }).catch(err => console.error("[TRANSITIONS] cycle failed", err)), TRANSITION_INTERVAL_MS);

  setTimeout(() => {
    startWaWorkerLoop().catch(err => {
      console.error("[WA_WORKER] Fatal error in worker loop:", err);
    });
  }, 5000);

  startSpecialistReminderLoop();
  console.log(`[STARTUP] Background jobs started (transitions every ${TRANSITION_INTERVAL_MS / 60000} min, wa_worker=continuous, not_completed=${NOT_COMPLETED_HOURS}h, payment_timeout=${PAYMENT_PENDING_TIMEOUT_HOURS}h, altegio_sync=30min day/120min night Almaty)`);

  app.use((err: any, _req: Request, res: Response, _next: NextFunction) => {
    const status = err.status || err.statusCode || 500;
    const message = err.message || "Internal Server Error";

    res.status(status).json({ message });
    throw err;
  });

  // importantly only setup vite in development and after
  // setting up all the other routes so the catch-all route
  // doesn't interfere with the other routes
  if (process.env.NODE_ENV === "production") {
    serveStatic(app);
  } else {
    const { setupVite } = await import("./vite");
    await setupVite(httpServer, app);
  }

  // ALWAYS serve the app on the port specified in the environment variable PORT
  // Railway provides PORT env var automatically
  const port = parseInt(process.env.PORT || "5000", 10);
  httpServer.listen(port, "0.0.0.0", () => {
    log(`serving on port ${port}`);
  });
})().catch((err) => {
  console.error("Fatal startup error:", err);
  process.exit(1);
});
