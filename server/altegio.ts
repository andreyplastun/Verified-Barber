import { storage } from "./storage";
import { db, pool } from "./db";
import { appConfig, bookings, reviews, specialists } from "@shared/schema";
import { eq, inArray, isNotNull, and, sql } from "drizzle-orm";
import { withDbSource } from "./db-egress";
import { coveredAltegioChangeWindow } from "./altegio-sync-schedule";
import { collectChangedAppointments } from "./altegio-change-pages";
import { createHash } from "node:crypto";
import { normalizePhone, resolveClientIdentity, handlePhoneAppearedLater } from "./client-identity";
import { getAltegioInvalidatedBookingStatus } from "./altegio-attendance-policy";

const ALTEGIO_BASE_URL = "https://api.alteg.io/api/v1";

const RETRY_DELAYS = [5 * 60 * 1000, 15 * 60 * 1000, 60 * 60 * 1000]; // 5min, 15min, 60min
const MAX_RETRIES = 3;

const BRANCH_CITY_MAP: Record<number, string> = {
  25692: "Алматы",
  37245: "Алматы",
  469919: "Алматы",
  766817: "Алматы",
  28196: "Астана",
  86692: "Астана",
  64381: "Караганда",
};

function getCityForBranch(companyId: number): string {
  return BRANCH_CITY_MAP[companyId] || "Алматы";
}

export const STAFF_ID_ALIASES: Record<number, { primaryStaffId: number; primaryCompanyId: number; aliasCompanyId: number }> = {
  1394519: { primaryStaffId: 57457, primaryCompanyId: 37245, aliasCompanyId: 469919 },
  2194088: { primaryStaffId: 57457, primaryCompanyId: 37245, aliasCompanyId: 766817 },
  2668559: { primaryStaffId: 2668558, primaryCompanyId: 37245, aliasCompanyId: 766817 },
  2982468: { primaryStaffId: 2982463, primaryCompanyId: 25692, aliasCompanyId: 25692 },
  2874598: { primaryStaffId: 2874603, primaryCompanyId: 766817, aliasCompanyId: 766817 },
};

interface AltegioConfig {
  partnerToken: string;
  userToken: string;
  companyId: number;
}

interface AltegioAppointmentData {
  staff_id: number;
  client: {
    phone: string;
    name: string;
  };
  datetime: string;
  comment?: string;
  save_if_busy?: boolean;
  attendance?: number;
  api_id?: string;
}

let cachedDbConfig: AltegioConfig | null = null;
let dbConfigLoaded = false;

async function loadConfigFromDb(): Promise<AltegioConfig | null> {
  try {
    const rows = await db.select().from(appConfig);
    const configMap: Record<string, string> = {};
    for (const row of rows) {
      configMap[row.key] = row.value;
    }
    const partnerToken = configMap["ALTEGIO_PARTNER_TOKEN"];
    const userToken = configMap["ALTEGIO_USER_TOKEN"];
    const companyId = configMap["ALTEGIO_COMPANY_ID"];
    if (partnerToken && userToken && companyId) {
      console.log(`[ALTEGIO] Loaded config from database (app_config table)`);
      return { partnerToken, userToken, companyId: parseInt(companyId, 10) };
    }
    return null;
  } catch (err) {
    console.warn(`[ALTEGIO] Failed to load config from database:`, err);
    return null;
  }
}

export async function initAltegioConfig(): Promise<void> {
  if (getConfigFromEnv()) {
    console.log(`[ALTEGIO] Config loaded from environment variables`);
    dbConfigLoaded = true;
    return;
  }
  cachedDbConfig = await loadConfigFromDb();
  dbConfigLoaded = true;
  if (cachedDbConfig) {
    console.log(`[ALTEGIO] Config loaded from database fallback`);
  } else {
    console.warn(`[ALTEGIO] No config found in env vars or database`);
  }
}

export function clearConfigCache(): void {
  cachedDbConfig = null;
  dbConfigLoaded = false;
}

function getConfigFromEnv(): AltegioConfig | null {
  const partnerToken = process.env.ALTEGIO_PARTNER_TOKEN;
  const userToken = process.env.ALTEGIO_USER_TOKEN;
  const companyId = process.env.ALTEGIO_COMPANY_ID;
  if (!partnerToken || !userToken || !companyId) return null;
  return { partnerToken, userToken, companyId: parseInt(companyId, 10) };
}

function getConfig(): AltegioConfig | null {
  const envConfig = getConfigFromEnv();
  if (envConfig) return envConfig;
  if (cachedDbConfig) return cachedDbConfig;
  if (!dbConfigLoaded) {
    console.warn(`[ALTEGIO] Config not yet loaded - call initAltegioConfig() first`);
  }
  return null;
}

function getHeaders(config: AltegioConfig) {
  return {
    "Accept": "application/vnd.api.v2+json",
    "Content-Type": "application/json",
    "Authorization": `Bearer ${config.partnerToken}, User ${config.userToken}`,
  };
}

export interface AltegioResolvedCompany {
  companyId: number;
  title: string;
  city: string;
  active: boolean;
  staff: Array<{ id: number; name: string; specialization: string | null }>;
}

export interface ResolvedBookform {
  companyId: number;
  /**
   * If the booking form locks the master step to a single professional
   * (steps[].step === "master", hidden === true, default > 0), this is that
   * staff_id. A personal link like n<id>.alteg.io that leads straight to one
   * barber carries his staff_id here, so we can bind directly to him instead of
   * the whole company. null when the form lets the client pick any master.
   */
  staffId: number | null;
}

/**
 * The number in a public booking link (n<NUMBER>.alteg.io) is a BOOKFORM id,
 * NOT the Altegio company_id. This resolves a bookform id to the real company_id
 * AND the locked master (if any) via GET /bookform/{id}.
 * Returns null if the id is not a valid bookform.
 */
export async function resolveBookform(bookformId: number): Promise<ResolvedBookform | null> {
  const config = getConfig();
  if (!config) return null;
  try {
    const response = await fetch(`${ALTEGIO_BASE_URL}/bookform/${bookformId}`, {
      method: "GET",
      headers: getHeaders(config),
    });
    if (!response.ok) return null;
    const json: any = await response.json().catch(() => null);
    const data = json?.data;
    const companyId = data?.company_id;
    if (typeof companyId !== "number" || companyId <= 0) return null;
    let staffId: number | null = null;
    const masterStep = Array.isArray(data?.steps)
      ? data.steps.find((s: any) => s?.step === "master")
      : null;
    const masterHidden = masterStep && (masterStep.hidden === true || masterStep.hidden === 1);
    if (masterHidden && typeof masterStep.default === "number" && masterStep.default > 0) {
      staffId = masterStep.default;
    }
    return { companyId, staffId };
  } catch (err) {
    console.warn(`[ALTEGIO] resolveBookform(${bookformId}) failed:`, err);
    return null;
  }
}

/**
 * Verify a company_id is real and reachable, returning title/city/active + staff
 * so the specialist can confirm "this is my salon" before we save the connection.
 * Returns null if the company cannot be read.
 */
export async function verifyAltegioCompany(companyId: number): Promise<AltegioResolvedCompany | null> {
  const config = getConfig();
  if (!config) return null;
  try {
    const [companyRes, staffRes] = await Promise.all([
      fetch(`${ALTEGIO_BASE_URL}/company/${companyId}`, { headers: getHeaders(config) }),
      fetch(`${ALTEGIO_BASE_URL}/book_staff/${companyId}`, { headers: getHeaders(config) }),
    ]);
    if (!companyRes.ok) return null;
    const cJson: any = await companyRes.json().catch(() => null);
    const c = cJson?.data;
    if (!c?.id) return null;
    const sJson: any = staffRes.ok ? await staffRes.json().catch(() => null) : null;
    const staff = Array.isArray(sJson?.data)
      ? sJson.data.map((s: any) => ({ id: s.id, name: s.name, specialization: s.specialization ?? null }))
      : [];
    return {
      companyId: c.id,
      title: c.public_title || c.title || "",
      city: c.city || "",
      active: c.active === 1 || c.active === true,
      staff,
    };
  } catch (err) {
    console.warn(`[ALTEGIO] verifyAltegioCompany(${companyId}) failed:`, err);
    return null;
  }
}

export type AltegioErrorType = 
  | "token_expired"
  | "access_revoked"
  | "api_unavailable"
  | "invalid_keys"
  | "staff_not_found"
  | "unknown";

export interface AltegioHealthResult {
  ok: boolean;
  errorType?: AltegioErrorType;
  errorDetail?: string;
  httpStatus?: number;
}

export type SyncAction = "create" | "update" | "cancel" | "complete";

export interface SyncResult {
  success: boolean;
  altegioId?: number;
  error?: string;
  errorType?: "temporary" | "permanent";
  httpStatus?: number;
}

function classifyAltegioError(httpStatus: number, responseBody?: any): AltegioErrorType {
  const msg = (responseBody?.meta?.message || responseBody?.message || "").toLowerCase();

  if (httpStatus === 401) {
    if (msg.includes("expired") || msg.includes("истек") || msg.includes("session")) {
      return "token_expired";
    }
    if (msg.includes("revoke") || msg.includes("отозван") || msg.includes("deactivat") || msg.includes("blocked")) {
      return "access_revoked";
    }
    return "token_expired";
  }

  if (httpStatus === 403) {
    if (msg.includes("revoke") || msg.includes("forbidden") || msg.includes("deactivat") || msg.includes("blocked") || msg.includes("отключ")) {
      return "access_revoked";
    }
    if (msg.includes("invalid") || msg.includes("credentials") || msg.includes("token") || msg.includes("ключ")) {
      return "invalid_keys";
    }
    return "invalid_keys";
  }

  if (httpStatus >= 500 || httpStatus === 502 || httpStatus === 503 || httpStatus === 504) {
    return "api_unavailable";
  }

  if (httpStatus === 404) {
    return "staff_not_found";
  }

  if (httpStatus === 429) return "api_unavailable";

  return "unknown";
}

function isTemporaryError(httpStatus: number): boolean {
  if (httpStatus >= 500) return true;
  if (httpStatus === 429) return true;
  return false;
}

function isTemporaryNetworkError(_err: Error): boolean {
  return true;
}

function isPermanentError(httpStatus: number): boolean {
  return httpStatus === 401 || httpStatus === 403;
}

export function isAltegioConfigured(): boolean {
  return getConfig() !== null;
}

async function updateSpecialistConnectionStatus(specialistId: number, status: "connected" | "error") {
  try {
    await storage.updateSpecialist(specialistId, { altegioConnectionStatus: status } as any);
  } catch (err) {
    console.error(`[ALTEGIO-SYNC] Failed to update connection status for specialist ${specialistId}:`, err);
  }
}

export async function checkAltegioHealth(specialistStaffId?: number | null, specialistCompanyId?: number | null): Promise<AltegioHealthResult> {
  const config = getConfig();
  if (!config) {
    return { ok: false, errorType: "invalid_keys", errorDetail: "not_configured" };
  }

  const companyId = specialistCompanyId || config.companyId;

  try {
    console.log(`[ALTEGIO-HEALTH] Checking health for company ${companyId}`);
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 10000);

    const response = await fetch(`${ALTEGIO_BASE_URL}/book_staff/${companyId}`, {
      method: "GET",
      headers: getHeaders(config),
      signal: controller.signal,
    });
    clearTimeout(timeout);

    let body: any = null;
    try { body = await response.json(); } catch {}

    if (response.ok && body?.success) {
      if (specialistStaffId) {
        const staffList = body.data || [];
        const found = staffList.some((s: any) => s.id === specialistStaffId);
        if (!found) {
          console.log(`[ALTEGIO-HEALTH] Staff ID ${specialistStaffId} not found in ${staffList.length} staff members`);
          return { ok: false, errorType: "staff_not_found", httpStatus: 200, errorDetail: `Staff ID ${specialistStaffId} not found` };
        }
      }
      console.log(`[ALTEGIO-HEALTH] OK`);
      return { ok: true };
    }

    const errorType = classifyAltegioError(response.status, body);
    const detail = body?.meta?.message || `HTTP ${response.status}`;
    console.error(`[ALTEGIO-HEALTH] Error: ${errorType} (${response.status}) - ${detail}`);
    return { ok: false, errorType, httpStatus: response.status, errorDetail: detail };
  } catch (err: any) {
    console.error(`[ALTEGIO-HEALTH] Network error:`, err.message);
    return { ok: false, errorType: "api_unavailable", errorDetail: err.message };
  }
}

function getConfiguredCompanyIds(): number[] {
  const raw = process.env.ALTEGIO_COMPANY_ID || "";
  return raw.split(",").map(s => parseInt(s.trim(), 10)).filter(n => !isNaN(n) && n > 0);
}

// TEMPORARY (salon-link test): branch Толе би is treated as not connected —
// no bookings and no masters are pulled from it. Remove after the test.
const TEMP_EXCLUDED_COMPANY_IDS = new Set([25692]);

async function fetchAllCompanyIds(): Promise<number[]> {
  return (await fetchAllCompanyIdsUnfiltered()).filter((id) => !TEMP_EXCLUDED_COMPANY_IDS.has(id));
}

async function fetchAllCompanyIdsUnfiltered(): Promise<number[]> {
  const config = getConfig();
  if (!config) return [];

  const configured = getConfiguredCompanyIds();

  try {
    console.log(`[ALTEGIO] Discovering all branches via API...`);
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15000);

    const response = await fetch(`${ALTEGIO_BASE_URL}/companies?my=1&count=100`, {
      method: "GET",
      headers: getHeaders(config),
      signal: controller.signal,
    });
    clearTimeout(timeout);

    let result: any = null;
    try { result = await response.json(); } catch {}

    if (response.ok && result?.success && Array.isArray(result.data)) {
      const discovered = result.data.map((c: any) => c.id).filter((id: number) => id > 0);
      const merged = [...new Set([...configured, ...discovered])];
      console.log(`[ALTEGIO] Discovered ${discovered.length} branches: ${discovered.join(", ")}`);
      console.log(`[ALTEGIO] Total branches (configured + discovered): ${merged.join(", ")}`);
      return merged;
    } else {
      console.warn(`[ALTEGIO] Branch discovery failed (${response.status}), using configured IDs only: ${configured.join(", ")}`);
      return configured;
    }
  } catch (err: any) {
    console.warn(`[ALTEGIO] Branch discovery error: ${err.message}, using configured IDs only: ${configured.join(", ")}`);
    return configured;
  }
}

// Returns the number of bookable services attached to a staff member in Altegio,
// or null if it could not be determined (API/network error). Used to distinguish
// real masters (who have services) from administrators / non-masters (0 services).
async function fetchStaffServiceCount(config: AltegioConfig, companyId: number, staffId: number): Promise<number | null> {
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 10000);
    const response = await fetch(`${ALTEGIO_BASE_URL}/book_services/${companyId}?staff_id=${staffId}`, {
      method: "GET",
      headers: getHeaders(config),
      signal: controller.signal,
    });
    clearTimeout(timeout);

    let result: any = null;
    try { result = await response.json(); } catch {}

    if (response.ok && result?.success) {
      const services = result.data?.services ?? (Array.isArray(result.data) ? result.data : []);
      return Array.isArray(services) ? services.length : 0;
    }
    // Could not determine (non-success response) -> null (fail open)
    return null;
  } catch (err: any) {
    console.warn(`[ALTEGIO] Service count check failed for staff ${staffId} (company ${companyId}): ${err.message}`);
    return null;
  }
}

// Altegio returns a default "no photo" placeholder URL (e.g.
// https://be.cdn.alteg.io/images/no-master-sm.png) when a master has no real
// avatar. Treat those placeholders as "no photo" so the profile is honestly
// flagged as missing a photo instead of storing a junk URL.
function normalizeAltegioAvatar(avatar: string | null | undefined): string | null {
  if (!avatar) return null;
  const url = String(avatar).trim();
  if (!url) return null;
  if (/no-master|no_master|no-photo|no_photo|placeholder/i.test(url)) return null;
  return url;
}

// Decide whether to overwrite an existing specialist's imageUrl with a fresh
// Altegio avatar. We only refresh when the current image is empty or itself an
// Altegio-hosted URL (previously pulled or a stale placeholder). Manually
// uploaded photos (e.g. Supabase Storage) are never overwritten.
function shouldRefreshAltegioAvatar(currentImageUrl: string | null | undefined, newAvatar: string): boolean {
  const current = String(currentImageUrl || "").trim();
  if (!current) return true;
  if (current === newAvatar) return false;
  return /(^|\.)alteg\.io\//i.test(current);
}

export async function fetchAltegioStaffList(): Promise<{ success: boolean; staff?: Array<{ id: number; name: string; avatar: string | null; specialization: string | null; companyId: number }>; companyId?: number; error?: string; errorType?: AltegioErrorType }> {
  const config = getConfig();
  if (!config) {
    return { success: false, error: "not_configured", errorType: "invalid_keys" };
  }

  const companyIds = await fetchAllCompanyIds();
  if (companyIds.length === 0) {
    return { success: false, error: "no_company_ids", errorType: "invalid_keys" };
  }

  const allStaff: Array<{ id: number; name: string; avatar: string | null; specialization: string | null; companyId: number }> = [];
  const errors: string[] = [];

  for (const cid of companyIds) {
    try {
      console.log(`[ALTEGIO] Fetching staff list for company ${cid}`);
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 10000);

      const response = await fetch(`${ALTEGIO_BASE_URL}/book_staff/${cid}`, {
        method: "GET",
        headers: getHeaders(config),
        signal: controller.signal,
      });
      clearTimeout(timeout);

      let result: any = null;
      try { result = await response.json(); } catch {}

      if (response.ok && result?.success) {
        const rawStaff = (result.data || []).map((s: any) => ({
          id: s.id,
          name: s.name,
          avatar: normalizeAltegioAvatar(s.avatar),
          specialization: s.specialization || null,
          companyId: cid,
        }));

        // Filter out non-masters (administrators etc.): keep only staff who have at
        // least one bookable service in Altegio. If the count can't be determined
        // (API error -> null), keep the staff to avoid dropping real masters.
        const serviceCounts = await Promise.all(
          rawStaff.map((s: any) => fetchStaffServiceCount(config, cid, s.id))
        );
        const staffList = rawStaff.filter((_: any, i: number) => serviceCounts[i] !== 0);
        const skipped = rawStaff.filter((_: any, i: number) => serviceCounts[i] === 0);
        if (skipped.length > 0) {
          console.log(`[ALTEGIO] Skipped ${skipped.length} staff without services for company ${cid}: ${skipped.map((s: any) => `${s.name} (id=${s.id})`).join(", ")}`);
        }
        console.log(`[ALTEGIO] Staff list loaded for company ${cid}: ${staffList.length} members with services (of ${rawStaff.length} total)`);
        allStaff.push(...staffList);
      } else {
        const errorType = classifyAltegioError(response.status, result);
        const errorMsg = result?.meta?.message || JSON.stringify(result).slice(0, 200);
        console.error(`[ALTEGIO] Staff list fetch failed for company ${cid}: ${response.status} (${errorType}) - ${errorMsg}`);
        errors.push(`Company ${cid}: ${errorMsg}`);
      }
    } catch (err: any) {
      console.error(`[ALTEGIO] Staff list fetch error for company ${cid} (api_unavailable):`, err.message);
      errors.push(`Company ${cid}: ${err.message}`);
    }
  }

  if (allStaff.length > 0) {
    console.log(`[ALTEGIO] Total staff loaded across ${companyIds.length} companies: ${allStaff.length} members`);
    return { success: true, staff: allStaff, companyId: companyIds[0] };
  }

  return { success: false, error: errors.join("; "), errorType: "api_unavailable" };
}

export async function autoMapAltegioStaff(): Promise<{ mapped: number; skipped: number; errors: string[] }> {
  const config = getConfig();
  if (!config) {
    console.log("[ALTEGIO-AUTOMAP] Altegio not configured, skipping auto-mapping");
    return { mapped: 0, skipped: 0, errors: [] };
  }

  const result = await fetchAltegioStaffList();
  if (!result.success || !result.staff) {
    console.error(`[ALTEGIO-AUTOMAP] Failed to fetch staff: ${result.error}`);
    return { mapped: 0, skipped: 0, errors: [result.error || "Failed to fetch staff"] };
  }

  const allSpecialists = await storage.getSpecialists();
  let mapped = 0;
  let skipped = 0;
  const errors: string[] = [];

  function normalizeName(name: string): string {
    return name.toLowerCase().trim().replace(/\s+/g, " ");
  }

  const mappedStaffIds = new Set<number>();
  const mappedSpecialistIds = new Set<number>();

  for (const s of allSpecialists as any[]) {
    if (s.altegioStaffId) {
      mappedStaffIds.add(s.altegioStaffId);
      mappedSpecialistIds.add(s.id);
    }
  }

  for (const staff of result.staff) {
    const staffNameNorm = normalizeName(staff.name);
    const staffCompanyId = (staff as any).companyId || config.companyId;

    const alreadyMapped = allSpecialists.find((s: any) => s.altegioStaffId === staff.id && s.altegioCompanyId === staffCompanyId);
    if (alreadyMapped) {
      // Refresh the avatar from Altegio for already-mapped specialists. We only
      // overwrite when the current image is empty or itself an Altegio-hosted
      // URL (i.e. previously pulled or a stale "no photo" placeholder). A
      // manually uploaded photo (Supabase Storage URL) is never touched.
      if (staff.avatar && shouldRefreshAltegioAvatar((alreadyMapped as any).imageUrl, staff.avatar)) {
        try {
          await storage.updateSpecialistAvatar(alreadyMapped.id, staff.avatar);
          console.log(`[ALTEGIO-AUTOMAP] Refreshed avatar for "${alreadyMapped.name}" (id=${alreadyMapped.id}) from Altegio`);
          mapped++;
        } catch (err: any) {
          errors.push(`Failed to refresh avatar for ${alreadyMapped.id}: ${err.message}`);
        }
      } else {
        skipped++;
      }
      continue;
    }

    const mappedByStaffOnly = allSpecialists.find((s: any) => s.altegioStaffId === staff.id);
    if (mappedByStaffOnly && !(mappedByStaffOnly as any).altegioCompanyId) {
      try {
        await storage.updateSpecialist(mappedByStaffOnly.id, { altegioCompanyId: staffCompanyId } as any);
        console.log(`[ALTEGIO-AUTOMAP] Updated companyId=${staffCompanyId} for "${mappedByStaffOnly.name}" (id=${mappedByStaffOnly.id})`);
        mapped++;
      } catch (err: any) {
        errors.push(`Failed to update companyId for ${mappedByStaffOnly.id}: ${err.message}`);
      }
      continue;
    }

    if (mappedStaffIds.has(staff.id) && mappedByStaffOnly) {
      skipped++;
      continue;
    }

    const staffCity = getCityForBranch(staffCompanyId);

    const sameNameSameCity = allSpecialists.find((s: any) =>
      s.isActive && normalizeName(s.name) === staffNameNorm && s.city === staffCity
    );

    if (sameNameSameCity && mappedSpecialistIds.has(sameNameSameCity.id)) {
      if ((sameNameSameCity as any).altegioStaffId) {
        STAFF_ID_ALIASES[staff.id] = {
          primaryStaffId: (sameNameSameCity as any).altegioStaffId,
          primaryCompanyId: (sameNameSameCity as any).altegioCompanyId,
          aliasCompanyId: staffCompanyId,
        };
        console.log(`[ALTEGIO-AUTOMAP] Same-city alias: "${staff.name}" (staffId=${staff.id}, company=${staffCompanyId}) → "${sameNameSameCity.name}" (id=${sameNameSameCity.id}, staffId=${(sameNameSameCity as any).altegioStaffId})`);
      }
      mappedStaffIds.add(staff.id);
      skipped++;
      continue;
    }

    let match = sameNameSameCity || allSpecialists.find((s: any) =>
      !mappedSpecialistIds.has(s.id) && normalizeName(s.name) === staffNameNorm
    );

    if (!match) {
      const staffFirstName = staffNameNorm.split(" ")[0];
      if (staffFirstName.length >= 4) {
        const candidates = allSpecialists.filter((s: any) => {
          if (mappedSpecialistIds.has(s.id)) return false;
          const specFirst = normalizeName(s.name).split(" ")[0];
          return specFirst === staffFirstName;
        });
        if (candidates.length === 1) {
          match = candidates[0];
        } else if (candidates.length > 1) {
          console.log(`[ALTEGIO-AUTOMAP] Multiple candidates for "${staff.name}" (id=${staff.id}, company=${staffCompanyId}), skipping auto-map`);
          errors.push(`Ambiguous match for "${staff.name}" (id=${staff.id}): ${candidates.map(c => c.name).join(", ")}`);
          continue;
        }
      }
    }

    if (!match) {
      try {
        const newSpecialist = await storage.createSpecialist({
          name: staff.name,
          specialty: staff.specialization || "Специалист",
          bio: "",
          imageUrl: staff.avatar || "",
          category: "barber",
          city: staffCity,
          status: "active",
          isActive: true,
          altegioStaffId: staff.id,
          altegioCompanyId: staffCompanyId,
          altegioConnectionStatus: "connected",
        } as any);
        mappedStaffIds.add(staff.id);
        mappedSpecialistIds.add(newSpecialist.id);
        console.log(`[ALTEGIO-AUTOMAP] Created new specialist "${staff.name}" (id=${newSpecialist.id}) from Altegio staff (staffId=${staff.id}, company=${staffCompanyId})`);
        mapped++;
      } catch (err: any) {
        const msg = `Failed to create specialist for Altegio staff "${staff.name}" (id=${staff.id}): ${err.message}`;
        console.error(`[ALTEGIO-AUTOMAP] ${msg}`);
        errors.push(msg);
      }
      continue;
    }

    try {
      await storage.updateSpecialist(match.id, {
        altegioStaffId: staff.id,
        altegioCompanyId: staffCompanyId,
        altegioConnectionStatus: "connected",
        altegioHistoryStatus: "unknown",
        altegioHistoryCheckedAt: null,
        altegioHistoryError: null,
      } as any);
      (match as any).altegioStaffId = staff.id;
      (match as any).altegioCompanyId = staffCompanyId;
      mappedStaffIds.add(staff.id);
      mappedSpecialistIds.add(match.id);
      console.log(`[ALTEGIO-AUTOMAP] Mapped "${staff.name}" (staffId=${staff.id}, company=${staffCompanyId}) → specialist "${match.name}" (id=${match.id})`);
      mapped++;
    } catch (err: any) {
      const msg = `Failed to update specialist ${match.id}: ${err.message}`;
      console.error(`[ALTEGIO-AUTOMAP] ${msg}`);
      errors.push(msg);
    }
  }

  console.log(`[ALTEGIO-AUTOMAP] Complete: ${mapped} mapped, ${skipped} already mapped, ${errors.length} unmatched`);

  await mergeDuplicateSpecialists();

  return { mapped, skipped, errors };
}

export async function mergeDuplicateSpecialists(): Promise<void> {
  const allSpecialists = await storage.getSpecialists();
  const active = allSpecialists.filter((s: any) => s.isActive);

  function normalizeName(name: string): string {
    return name.toLowerCase().trim().replace(/\s+/g, " ");
  }

  const groups: Record<string, typeof active> = {};
  for (const s of active) {
    const key = `${normalizeName(s.name)}|${s.city || 'Алматы'}`;
    if (!groups[key]) groups[key] = [];
    groups[key].push(s);
  }

  for (const key of Object.keys(groups)) {
    const members = groups[key];
    if (members.length <= 1) continue;

    const primary = members.reduce((a: any, b: any) => {
      const aBookings = (a as any).altegioStaffId ? 1 : 0;
      const bBookings = (b as any).altegioStaffId ? 1 : 0;
      if (aBookings !== bBookings) return aBookings > bBookings ? a : b;
      return a.id < b.id ? a : b;
    });

    const duplicates = members.filter((m: any) => m.id !== primary.id);
    
    for (const dup of duplicates) {
      console.log(`[MERGE-DUPLICATES] Merging "${dup.name}" (id=${dup.id}, staffId=${(dup as any).altegioStaffId}) → "${primary.name}" (id=${primary.id}, staffId=${(primary as any).altegioStaffId})`);

      try {
        const dupBookings = await db.select().from(bookings).where(eq(bookings.specialistId, dup.id));
        if (dupBookings.length > 0) {
          await db.update(bookings).set({ specialistId: primary.id }).where(eq(bookings.specialistId, dup.id));
          console.log(`[MERGE-DUPLICATES] Moved ${dupBookings.length} bookings from specialist ${dup.id} → ${primary.id}`);
        }

        const dupReviews = await db.select().from(reviews).where(eq(reviews.specialistId, dup.id));
        if (dupReviews.length > 0) {
          await db.update(reviews).set({ specialistId: primary.id }).where(eq(reviews.specialistId, dup.id));
          console.log(`[MERGE-DUPLICATES] Moved ${dupReviews.length} reviews from specialist ${dup.id} → ${primary.id}`);
        }

        await storage.updateSpecialist(dup.id, { isActive: false } as any);

        if ((dup as any).altegioStaffId && (primary as any).altegioStaffId) {
          STAFF_ID_ALIASES[(dup as any).altegioStaffId] = {
            primaryStaffId: (primary as any).altegioStaffId,
            primaryCompanyId: (primary as any).altegioCompanyId,
            aliasCompanyId: (dup as any).altegioCompanyId,
          };
        }

        console.log(`[MERGE-DUPLICATES] Deactivated duplicate specialist ${dup.id}`);
      } catch (err: any) {
        console.error(`[MERGE-DUPLICATES] Failed to merge specialist ${dup.id}: ${err.message}`);
      }
    }
  }
}

async function makeAltegioRequest(
  url: string,
  method: string,
  body: any | null,
  logCtx: { action: SyncAction; bookingId: number; specialistId: number; retryCount: number },
): Promise<{ ok: boolean; status: number; data?: any; error?: string }> {
  const config = getConfig();
  if (!config) return { ok: false, status: 0, error: "not_configured" };

  const options: RequestInit = {
    method,
    headers: getHeaders(config),
  };
  if (body) options.body = JSON.stringify(body);

  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15000);
    const response = await fetch(url, { ...options, signal: controller.signal });
    clearTimeout(timeout);

    let responseData: any = null;
    try { responseData = await response.json(); } catch {}

    console.log(
      `[ALTEGIO-SYNC] ${logCtx.action} booking=${logCtx.bookingId} specialist=${logCtx.specialistId} ` +
      `retry=${logCtx.retryCount} status=${response.status} ` +
      `type=${response.ok ? 'success' : (isPermanentError(response.status) ? 'permanent' : 'temporary')} ` +
      `body=${JSON.stringify(responseData).slice(0, 300)}`
    );

    if (response.ok || response.status === 204) {
      await updateSpecialistConnectionStatus(logCtx.specialistId, "connected");
      return { ok: true, status: response.status, data: responseData };
    }

    if (isPermanentError(response.status)) {
      await updateSpecialistConnectionStatus(logCtx.specialistId, "error");
    }

    const errorMsg = responseData?.meta?.message || `HTTP ${response.status}`;
    return { ok: false, status: response.status, data: responseData, error: errorMsg };
  } catch (err: any) {
    console.log(
      `[ALTEGIO-SYNC] ${logCtx.action} booking=${logCtx.bookingId} specialist=${logCtx.specialistId} ` +
      `retry=${logCtx.retryCount} type=temporary network_error=${err.message}`
    );
    return { ok: false, status: 0, error: err.message };
  }
}

export async function syncBookingToAltegio(
  booking: {
    id: number;
    specialistId: number;
    customerName: string;
    customerPhone: string | null;
    appointmentTime: Date;
    altegioAppointmentId?: number | null;
    status: string;
    updatedFrom?: string | null;
  },
  specialist: {
    altegioStaffId?: number | null;
    altegioCompanyId?: number | null;
  } | null,
  action: SyncAction,
): Promise<SyncResult> {
  if (!isAltegioConfigured()) {
    return { success: false, error: "not_configured" };
  }

  if (booking.updatedFrom === "altegio") {
    console.log(`[ALTEGIO-SYNC] Skipping sync for booking ${booking.id} - came from Altegio (loop protection)`);
    return { success: true };
  }

  if (!specialist?.altegioStaffId) {
    console.log(`[ALTEGIO-SYNC] Specialist ${booking.specialistId} has no altegioStaffId, skipping sync`);
    return { success: false, error: "no_altegio_staff_id" };
  }

  const config = getConfig()!;
  const companyId = specialist.altegioCompanyId || config.companyId;
  const logCtx = { action, bookingId: booking.id, specialistId: booking.specialistId, retryCount: 0 };

  switch (action) {
    case "create": {
      if (booking.altegioAppointmentId) {
        return syncBookingToAltegio(booking, specialist, "update");
      }
      const body: AltegioAppointmentData = {
        staff_id: specialist.altegioStaffId,
        client: { phone: booking.customerPhone || "", name: booking.customerName },
        datetime: new Date(booking.appointmentTime).toISOString(),
        save_if_busy: true,
        api_id: String(booking.id),
      };
      const result = await makeAltegioRequest(
        `${ALTEGIO_BASE_URL}/records/${companyId}`, "POST", body, logCtx
      );
      if (result.ok) {
        const altegioId = Array.isArray(result.data?.data) ? result.data.data[0]?.id : result.data?.data?.id;
        return { success: true, altegioId };
      }
      return {
        success: false,
        error: result.error,
        errorType: (result.status === 0 || isTemporaryError(result.status)) ? "temporary" : "permanent",
        httpStatus: result.status,
      };
    }

    case "update": {
      if (!booking.altegioAppointmentId) {
        return syncBookingToAltegio(booking, specialist, "create");
      }
      const body: Record<string, any> = {
        datetime: new Date(booking.appointmentTime).toISOString(),
        client: { name: booking.customerName, phone: booking.customerPhone || "" },
      };
      const result = await makeAltegioRequest(
        `${ALTEGIO_BASE_URL}/record/${companyId}/${booking.altegioAppointmentId}`, "PUT", body, logCtx
      );
      if (result.ok) return { success: true };
      return {
        success: false,
        error: result.error,
        errorType: (result.status === 0 || isTemporaryError(result.status)) ? "temporary" : "permanent",
        httpStatus: result.status,
      };
    }

    case "cancel": {
      if (!booking.altegioAppointmentId) return { success: true };
      const result = await makeAltegioRequest(
        `${ALTEGIO_BASE_URL}/record/${companyId}/${booking.altegioAppointmentId}`, "DELETE", null, logCtx
      );
      if (result.ok) return { success: true };
      return {
        success: false,
        error: result.error,
        errorType: (result.status === 0 || isTemporaryError(result.status)) ? "temporary" : "permanent",
        httpStatus: result.status,
      };
    }

    case "complete": {
      if (!booking.altegioAppointmentId) return { success: true };
      const body = { attendance: 1 };
      const result = await makeAltegioRequest(
        `${ALTEGIO_BASE_URL}/record/${companyId}/${booking.altegioAppointmentId}`, "PUT", body, logCtx
      );
      if (result.ok) return { success: true };
      return {
        success: false,
        error: result.error,
        errorType: (result.status === 0 || isTemporaryError(result.status)) ? "temporary" : "permanent",
        httpStatus: result.status,
      };
    }

    default:
      return { success: false, error: `Unknown action: ${action}` };
  }
}

const pendingRetries = new Map<number, NodeJS.Timeout>();

export function cancelRetry(bookingId: number) {
  const timer = pendingRetries.get(bookingId);
  if (timer) {
    clearTimeout(timer);
    pendingRetries.delete(bookingId);
    console.log(`[ALTEGIO-SYNC] Cancelled retry for booking ${bookingId}`);
  }
}

export async function syncWithRetry(
  booking: {
    id: number;
    specialistId: number;
    customerName: string;
    customerPhone: string | null;
    appointmentTime: Date;
    altegioAppointmentId?: number | null;
    status: string;
    updatedFrom?: string | null;
  },
  specialist: {
    altegioStaffId?: number | null;
    altegioCompanyId?: number | null;
  } | null,
  action: SyncAction,
  retryCount: number = 0,
): Promise<SyncResult> {
  const result = await syncBookingToAltegio(booking, specialist, action);

  if (result.success) {
    cancelRetry(booking.id);
    const updateData: any = {
      updatedFrom: "rateus",
      altegioSyncStatus: "synced",
      altegioSyncError: null,
      altegioRetryCount: retryCount,
    };
    if (result.altegioId) {
      updateData.altegioAppointmentId = result.altegioId;
    }
    await storage.updateBooking(booking.id, updateData);
    return result;
  }

  if (result.error === "not_configured" || result.error === "no_altegio_staff_id") {
    return result;
  }

  if (result.errorType === "permanent") {
    cancelRetry(booking.id);
    await storage.updateBooking(booking.id, {
      updatedFrom: "rateus",
      altegioSyncStatus: "error",
      altegioSyncError: result.error || null,
      altegioRetryCount: retryCount,
    } as any);
    console.log(
      `[ALTEGIO-SYNC] Permanent error for booking ${booking.id}, action=${action}, error=${result.error} - no retry`
    );
    return result;
  }

  if (retryCount < MAX_RETRIES) {
    const delay = RETRY_DELAYS[Math.min(retryCount, RETRY_DELAYS.length - 1)];
    const nextRetry = retryCount + 1;

    await storage.updateBooking(booking.id, {
      updatedFrom: "rateus",
      altegioSyncStatus: "pending",
      altegioSyncError: result.error || null,
      altegioRetryCount: retryCount,
      altegioLastRetryAt: new Date(),
    } as any);

    console.log(
      `[ALTEGIO-SYNC] Scheduling retry ${nextRetry}/${MAX_RETRIES} for booking ${booking.id}, ` +
      `action=${action}, delay=${delay / 1000}s, error=${result.error}`
    );

    const timer = setTimeout(async () => {
      pendingRetries.delete(booking.id);
      try {
        const freshBooking = await storage.getBooking(booking.id);
        if (!freshBooking) {
          console.log(`[ALTEGIO-SYNC] Booking ${booking.id} deleted, skipping retry`);
          return;
        }
        if (freshBooking.status === "cancelled") {
          console.log(`[ALTEGIO-SYNC] Booking ${booking.id} cancelled, skipping retry`);
          return;
        }

        const spec = await storage.getSpecialist(freshBooking.specialistId);
        if (!spec || !(spec as any).altegioStaffId) {
          console.log(`[ALTEGIO-SYNC] Specialist disconnected for booking ${booking.id}, skipping retry`);
          await storage.updateBooking(booking.id, {
            altegioSyncStatus: "error",
            altegioSyncError: "Specialist disconnected",
          } as any);
          return;
        }

        await syncWithRetry(
          { ...freshBooking, appointmentTime: new Date(freshBooking.appointmentTime) },
          { altegioStaffId: (spec as any).altegioStaffId, altegioCompanyId: (spec as any).altegioCompanyId },
          action,
          nextRetry,
        );
      } catch (err) {
        console.error(`[ALTEGIO-SYNC] Retry ${nextRetry} error for booking ${booking.id}:`, err);
        await storage.updateBooking(booking.id, {
          altegioSyncStatus: "error",
          altegioSyncError: `Retry ${nextRetry} failed`,
          altegioRetryCount: nextRetry,
        } as any);
      }
    }, delay);

    pendingRetries.set(booking.id, timer);
    return result;
  }

  cancelRetry(booking.id);
  await storage.updateBooking(booking.id, {
    updatedFrom: "rateus",
    altegioSyncStatus: "error",
    altegioSyncError: result.error || "Max retries exceeded",
    altegioRetryCount: retryCount,
    altegioLastRetryAt: new Date(),
  } as any);

  console.log(
    `[ALTEGIO-SYNC] All ${MAX_RETRIES} retries exhausted for booking ${booking.id}, action=${action}, ` +
    `marking as failed. Error: ${result.error}`
  );

  return result;
}

export async function manualRetrySync(bookingId: number): Promise<SyncResult> {
  const booking = await storage.getBooking(bookingId);
  if (!booking) return { success: false, error: "Booking not found" };

  if (booking.status === "cancelled") {
    return { success: false, error: "Booking is cancelled" };
  }

  const specialist = await storage.getSpecialist(booking.specialistId);
  if (!specialist || !(specialist as any).altegioStaffId) {
    return { success: false, error: "Specialist not connected to Altegio" };
  }

  const action: SyncAction = booking.altegioAppointmentId
    ? (booking.status === "completed" ? "complete" : "update")
    : "create";

  console.log(`[ALTEGIO-SYNC] Manual retry for booking ${bookingId}, action=${action}`);

  await storage.updateBooking(bookingId, {
    altegioSyncStatus: "pending",
    altegioSyncError: null,
    altegioRetryCount: 0,
  } as any);

  return syncWithRetry(
    { ...booking, appointmentTime: new Date(booking.appointmentTime) },
    { altegioStaffId: (specialist as any).altegioStaffId, altegioCompanyId: (specialist as any).altegioCompanyId },
    action,
    0,
  );
}

export async function createAltegioAppointment(
  staffId: number,
  clientName: string,
  clientPhone: string,
  datetime: Date,
  comment?: string,
  rateusBookingId?: number,
): Promise<{ success: boolean; altegioId?: number; error?: string }> {
  const config = getConfig();
  if (!config) return { success: false, error: "not_configured" };

  const body: AltegioAppointmentData = {
    staff_id: staffId,
    client: { phone: clientPhone, name: clientName },
    datetime: datetime.toISOString(),
    save_if_busy: true,
    comment: comment || undefined,
  };
  if (rateusBookingId) body.api_id = String(rateusBookingId);

  try {
    const response = await fetch(`${ALTEGIO_BASE_URL}/records/${config.companyId}`, {
      method: "POST",
      headers: getHeaders(config),
      body: JSON.stringify(body),
    });
    const result = await response.json();
    if (response.ok && result.success) {
      const altegioId = Array.isArray(result.data) ? result.data[0]?.id : result.data?.id;
      return { success: true, altegioId };
    }
    const errorMsg = result?.meta?.message || JSON.stringify(result).slice(0, 200);
    return { success: false, error: errorMsg };
  } catch (err: any) {
    return { success: false, error: err.message };
  }
}

export async function completeAltegioAppointment(
  altegioAppointmentId: number,
  companyId: number | null,
): Promise<{ success: boolean; error?: string }> {
  const config = getConfig();
  if (!config) return { success: false, error: "not_configured" };

  const locationId = companyId || config.companyId;
  try {
    const response = await fetch(`${ALTEGIO_BASE_URL}/record/${locationId}/${altegioAppointmentId}`, {
      method: "PUT",
      headers: getHeaders(config),
      body: JSON.stringify({ attendance: 1 }),
    });
    const result = await response.json();
    if (response.ok && result.success) return { success: true };
    const errorMsg = result?.meta?.message || `HTTP ${response.status}`;
    return { success: false, error: errorMsg };
  } catch (err: any) {
    return { success: false, error: err.message };
  }
}

export interface AltegioAppointmentRecord {
  id: number;
  company_id: number;
  staff_id: number;
  datetime: string;
  attendance: number;
  visit_attendance: number;
  deleted: boolean;
  client?: {
    id?: number;
    name?: string;
    phone?: string;
    email?: string;
  } | null;
  services?: Array<{
    id: number;
    title: string;
    cost: number;
  }>;
  comment?: string;
  seance_length?: number;
}

export async function fetchUpcomingAppointments(companyId: number, options?: { staffId?: number; startDate?: string; endDate?: string; changedAfter?: string; changedBefore?: string; includeDeleted?: boolean; page?: number; count?: number }): Promise<{ success: boolean; appointments?: AltegioAppointmentRecord[]; total?: number; error?: string }> {
  const config = getConfig();
  if (!config) return { success: false, error: "not_configured" };

  const params = new URLSearchParams();
  if (options?.staffId) params.set("staff_id", String(options.staffId));
  if (options?.startDate) params.set("start_date", options.startDate);
  if (options?.endDate) params.set("end_date", options.endDate);
  if (options?.changedAfter) params.set("changed_after", options.changedAfter);
  if (options?.changedBefore) params.set("changed_before", options.changedBefore);
  if (options?.includeDeleted) params.set("with_deleted", "1");
  params.set("page", String(options?.page || 1));
  params.set("count", String(options?.count || 200));

  // New documented endpoint supports changed_after/before and with_deleted.
  const endpoint = options?.changedBefore ? `locations/${companyId}/appointments` : `records/${companyId}`;
  const url = `${ALTEGIO_BASE_URL}/${endpoint}?${params.toString()}`;

  try {
    console.log(`[ALTEGIO-FETCH] Fetching appointments for company ${companyId}, staff=${options?.staffId || "all"}, range=${options?.startDate}..${options?.endDate}`);
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15000);

    const response = await fetch(url, {
      method: "GET",
      headers: getHeaders(config),
      signal: controller.signal,
    });
    clearTimeout(timeout);

    let result: any = null;
    try { result = await response.json(); } catch {}

    if (response.ok && result?.success && Array.isArray(result.data)) {
      const appointments = result.data as AltegioAppointmentRecord[];
      const totalCount = result.meta?.total_count;
      console.log(`[ALTEGIO-FETCH] Got ${appointments.length} appointments for company ${companyId} (total_count=${totalCount ?? 'unknown'})`);
      return { success: true, appointments, total: totalCount ?? undefined };
    }

    const errorMsg = result?.meta?.message || `HTTP ${response.status}`;
    console.error(`[ALTEGIO-FETCH] Error fetching appointments: ${errorMsg}`);
    return { success: false, error: errorMsg };
  } catch (err: any) {
    console.error(`[ALTEGIO-FETCH] Network error: ${err.message}`);
    return { success: false, error: err.message };
  }
}

const HISTORY_BACKFILL_START_DATE = "2010-01-01";
const HISTORY_RETRY_MS = 6 * 60 * 60 * 1000;
const HISTORY_STALE_PENDING_MS = 60 * 60 * 1000;
const HISTORY_MAX_PAGES_PER_TARGET = 500;

export async function backfillPendingAltegioHistories(maxSpecialists = 1): Promise<{
  ready: number;
  unavailable: number;
  skipped: number;
}> {
  const now = Date.now();
  const allSpecialists = await storage.getSpecialists();
  const candidates = allSpecialists.filter((specialist: any) => {
    if (!specialist.altegioStaffId || !specialist.altegioCompanyId) return false;
    if (specialist.altegioConnectionStatus !== "connected") return false;
    if (specialist.altegioHistoryStatus === "ready") return false;
    const checkedAt = specialist.altegioHistoryCheckedAt
      ? new Date(specialist.altegioHistoryCheckedAt).getTime()
      : 0;
    if (specialist.altegioHistoryStatus === "pending" && now - checkedAt < HISTORY_STALE_PENDING_MS) {
      return false;
    }
    if (specialist.altegioHistoryStatus === "unavailable" && now - checkedAt < HISTORY_RETRY_MS) {
      return false;
    }
    return true;
  }).slice(0, Math.max(0, maxSpecialists));

  let ready = 0;
  let unavailable = 0;
  const skipped = Math.max(0, allSpecialists.length - candidates.length);
  const endDate = new Date().toISOString().slice(0, 10);

  for (const specialist of candidates as any[]) {
    await storage.updateSpecialist(specialist.id, {
      altegioHistoryStatus: "pending",
      altegioHistoryCheckedAt: new Date(),
      altegioHistoryError: null,
    } as any);

    const targetMap = new Map<string, { companyId: number; staffId: number }>();
    const addTarget = (companyId: number, staffId: number) => {
      targetMap.set(`${companyId}:${staffId}`, { companyId, staffId });
    };
    addTarget(Number(specialist.altegioCompanyId), Number(specialist.altegioStaffId));
    for (const [aliasStaffIdRaw, alias] of Object.entries(STAFF_ID_ALIASES)) {
      if (
        alias.primaryStaffId === Number(specialist.altegioStaffId)
        && alias.primaryCompanyId === Number(specialist.altegioCompanyId)
      ) {
        addTarget(alias.aliasCompanyId, Number(aliasStaffIdRaw));
      }
    }

    const firstByClient = new Map<number, {
      altegioClientId: number;
      firstAppointmentAt: Date;
      firstAltegioAppointmentId: number;
    }>();
    let failure: string | null = null;

    for (const target of targetMap.values()) {
      let windowStart = new Date(`${HISTORY_BACKFILL_START_DATE}T00:00:00.000Z`);
      const finalDate = new Date(`${endDate}T00:00:00.000Z`);
      while (windowStart <= finalDate && !failure) {
        const windowEnd = new Date(windowStart);
        windowEnd.setUTCDate(windowEnd.getUTCDate() + 364);
        if (windowEnd > finalDate) windowEnd.setTime(finalDate.getTime());
        const startDate = windowStart.toISOString().slice(0, 10);
        const windowEndDate = windowEnd.toISOString().slice(0, 10);
        let page = 1;
        let fetched = 0;

        while (page <= HISTORY_MAX_PAGES_PER_TARGET) {
          const result = await fetchUpcomingAppointments(target.companyId, {
            staffId: target.staffId,
            startDate,
            endDate: windowEndDate,
            page,
            count: 200,
          });
          if (!result.success || !result.appointments) {
            failure = `company=${target.companyId} staff=${target.staffId} window=${startDate}:${windowEndDate}: ${result.error || "history_fetch_failed"}`;
            break;
          }
          fetched += result.appointments.length;
          for (const appointment of result.appointments) {
            const clientId = appointment.client?.id ? Number(appointment.client.id) : null;
            if (!clientId || appointment.deleted || appointment.attendance !== 1) continue;
            const appointmentAt = new Date(appointment.datetime);
            if (Number.isNaN(appointmentAt.getTime())) continue;
            const current = firstByClient.get(clientId);
            if (
              !current
              || appointmentAt < current.firstAppointmentAt
              || (
                appointmentAt.getTime() === current.firstAppointmentAt.getTime()
                && appointment.id < current.firstAltegioAppointmentId
              )
            ) {
              firstByClient.set(clientId, {
                altegioClientId: clientId,
                firstAppointmentAt: appointmentAt,
                firstAltegioAppointmentId: appointment.id,
              });
            }
          }
          if (
            result.appointments.length < 200
            || (result.total != null && fetched >= result.total)
          ) {
            break;
          }
          page++;
          await new Promise((resolve) => setTimeout(resolve, 200));
        }
        if (!failure && page > HISTORY_MAX_PAGES_PER_TARGET) {
          failure = `company=${target.companyId} staff=${target.staffId} window=${startDate}:${windowEndDate}: history_page_limit`;
          break;
        }
        windowStart = new Date(windowEnd);
        windowStart.setUTCDate(windowStart.getUTCDate() + 1);
      }
      if (failure) break;
    }

    if (failure) {
      await storage.updateSpecialist(specialist.id, {
        altegioHistoryStatus: "unavailable",
        altegioHistoryCheckedAt: new Date(),
        altegioHistoryError: failure.slice(0, 500),
      } as any);
      console.warn(`[ALTEGIO-HISTORY] specialist=${specialist.id} unavailable: ${failure}`);
      unavailable++;
      continue;
    }

    await storage.replaceAltegioClientHistory(specialist.id, [...firstByClient.values()]);
    console.log(`[ALTEGIO-HISTORY] specialist=${specialist.id} ready, clients=${firstByClient.size}, targets=${targetMap.size}`);
    ready++;
  }

  return { ready, unavailable, skipped };
}

let syncInFlight: ReturnType<typeof syncUpcomingAppointmentsImpl> | undefined;
export function syncUpcomingAppointments(opts?: { onCompleted?: (bookingId: number, altegioInfo?: { staffId?: number; companyId?: number }) => Promise<any> }) {
  return syncInFlight ??= withDbSource("altegio_sync", () => syncUpcomingAppointmentsImpl(opts))
    .finally(() => { syncInFlight = undefined; });
}

async function syncUpcomingAppointmentsImpl(opts?: { onCompleted?: (bookingId: number, altegioInfo?: { staffId?: number; companyId?: number }) => Promise<any> }): Promise<{ imported: number; updated: number; skipped: number; errors: string[] }> {
  const config = getConfig();
  if (!config) {
    console.log("[ALTEGIO-SYNC-APPTS] Not configured, skipping");
    return { imported: 0, updated: 0, skipped: 0, errors: ["not_configured"] };
  }

  const connectedSpecialists = await db.select({
    id: specialists.id, name: specialists.name, altegioStaffId: specialists.altegioStaffId,
    altegioCompanyId: specialists.altegioCompanyId,
  }).from(specialists).where(and(isNotNull(specialists.altegioStaffId), isNotNull(specialists.altegioCompanyId)));

  if (connectedSpecialists.length === 0) {
    console.log("[ALTEGIO-SYNC-APPTS] No connected specialists, skipping");
    return { imported: 0, updated: 0, skipped: 0, errors: [] };
  }

  const companyIds = await fetchAllCompanyIds();
  if (companyIds.length === 0) {
    return { imported: 0, updated: 0, skipped: 0, errors: ["no_companies"] };
  }

  let imported = 0;
  let updated = 0;
  let skipped = 0;
  const errors: string[] = [];

  // Also include specialist IDs and cross-company aliases: a remap must import
  // unchanged future appointments for the new owner, not just client-history rows.
  const coverage = createHash("sha256").update(JSON.stringify({
    mappings: connectedSpecialists.map(s => [s.id, s.altegioCompanyId, s.altegioStaffId])
      .sort((a, b) => Number(a[0]) - Number(b[0])),
    aliases: STAFF_ID_ALIASES,
  })).digest("hex");
  for (const companyId of companyIds) {
    const cycleStarted = new Date();
    const cursorKey = `ALTEGIO_RECORDS_CURSOR_${companyId}`;
    const coverageKey = `ALTEGIO_RECORDS_COVERAGE_${companyId}`;
    const stateRows = await db.select({key: appConfig.key, value: appConfig.value}).from(appConfig)
      .where(inArray(appConfig.key, [cursorKey, coverageKey]));
    const state = new Map(stateRows.map(r => [r.key,r.value]));
    const window = coveredAltegioChangeWindow(
      state.get(cursorKey) ?? null, state.get(coverageKey) ?? null, coverage, cycleStarted,
    );
    const errorsBefore = errors.length;
    let allAppointments: AltegioAppointmentRecord[] = [];
    try {
      allAppointments = await collectChangedAppointments((page, count) =>
        fetchUpcomingAppointments(companyId, { ...window, count, page }));
    } catch (error: any) {
      errors.push(`company ${companyId}: ${error.message}`);
      continue;
    }
    console.log(`[ALTEGIO-SYNC-APPTS] Company ${companyId}: fetched ${allAppointments.length} changed appointments`);

    // Process chronologically so the first stored occurrence of a client ID is
    // also the earliest visit in this sync window.
    allAppointments.sort((a, b) =>
      new Date(a.datetime).getTime() - new Date(b.datetime).getTime()
    );

    // Read only comparison fields, in bounded batches rather than one full row per visit.
    const existingById = new Map<number, {
      id: number; status: string; specialistId: number; altegioStaffId: number | null;
      appointmentTime: Date | null; customerName: string; altegioClientId: number | null;
      normalizedPhone: string | null;
    }>();
    for (let offset = 0; offset < allAppointments.length; offset += 200) {
      const ids = allAppointments.slice(offset, offset + 200).map(a => a.id);
      const rows = await db.select({
        id: bookings.id, status: bookings.status, specialistId: bookings.specialistId,
        altegioAppointmentId: bookings.altegioAppointmentId, altegioStaffId: bookings.altegioStaffId,
        appointmentTime: bookings.appointmentTime, customerName: bookings.customerName,
        altegioClientId: bookings.altegioClientId, normalizedPhone: bookings.normalizedPhone,
      }).from(bookings).where(inArray(bookings.altegioAppointmentId, ids));
      for (const row of rows) if (row.altegioAppointmentId != null) existingById.set(row.altegioAppointmentId, row);
    }
    for (const appt of allAppointments) {
      const existing = existingById.get(appt.id);
      const invalidatedStatus = getAltegioInvalidatedBookingStatus(
        existing?.status || "scheduled",
        appt.attendance,
        appt.deleted,
      );
      if (invalidatedStatus) {
        if (existing && existing.status !== invalidatedStatus) {
          await storage.updateBooking(existing.id, {
            status: invalidatedStatus,
            updatedFrom: "altegio",
          } as any);
          console.log(`[ALTEGIO-SYNC-INVALIDATED] booking=${existing.id} attendance=${appt.attendance} deleted=${appt.deleted} moved_to=${invalidatedStatus}`);
        }
        skipped++; continue;
      }

      if (existing) {
        const apptTime = new Date(appt.datetime);
        const clientName = appt.client?.name || "Клиент Altegio";
        const clientPhone = appt.client?.phone || "";
        const altClientId = appt.client?.id ? Number(appt.client.id) : null;
        let didUpdate = false;

        if (appt.staff_id === 2879303 || appt.company_id === 28196) {
          console.log(`[ALTEGIO-SYNC-EXISTING] appt=${appt.id} staff_id=${appt.staff_id} company=${appt.company_id} client=${clientName} booking=${existing.id} status=${existing.status} attendance=${appt.attendance}`);
        }

        if (appt.staff_id) {
          let effectiveStaffId = appt.staff_id;
          let effectiveCompanyId = appt.company_id;
          const alias = STAFF_ID_ALIASES[appt.staff_id];
          if (alias) {
            effectiveStaffId = alias.primaryStaffId;
            effectiveCompanyId = alias.primaryCompanyId;
          }
          const matchedSpec = effectiveCompanyId
            ? connectedSpecialists.find((s: any) => s.altegioStaffId === effectiveStaffId && s.altegioCompanyId === effectiveCompanyId)
            : null;
          const newSpec = matchedSpec || connectedSpecialists.find((s: any) => s.altegioStaffId === effectiveStaffId);
          if (newSpec && newSpec.id !== existing.specialistId) {
            console.log(`[ALTEGIO-SYNC-REASSIGN] Booking ${existing.id} (${existing.customerName}): specialist ${existing.specialistId} → ${newSpec.id} (${newSpec.name}), staff_id ${existing.altegioStaffId} → ${appt.staff_id}`);
            await storage.updateBooking(existing.id, {
              specialistId: newSpec.id,
              altegioStaffId: appt.staff_id,
              updatedFrom: "altegio",
            } as any);
            didUpdate = true;
          } else if (!newSpec) {
            console.log(`[ALTEGIO-SYNC-REASSIGN] Booking ${existing.id}: staff_id changed to ${appt.staff_id} but no specialist match found, keeping specialist=${existing.specialistId}`);
          }
        }

        const existingApptTime = existing.appointmentTime ? new Date(existing.appointmentTime).getTime() : 0;
        const newApptTime = apptTime.getTime();
        if (newApptTime && Math.abs(existingApptTime - newApptTime) > 60000) {
          await storage.updateBooking(existing.id, {
            appointmentTime: apptTime,
            updatedFrom: "altegio",
          } as any);
          console.log(`[ALTEGIO-SYNC-TIME] Booking ${existing.id} (${existing.customerName}): time updated ${new Date(existingApptTime).toISOString()} → ${apptTime.toISOString()}`);
          didUpdate = true;
        }

        const needsNameUpdate = existing.customerName === "Клиент Altegio" && clientName !== "Клиент Altegio";
        if (needsNameUpdate) {
          const updateFields: any = {
            customerName: clientName,
            customerPhone: clientPhone || null,
            updatedFrom: "altegio",
          };
          await storage.updateBooking(existing.id, updateFields);
          didUpdate = true;
        }

        if (altClientId && !existing.altegioClientId) {
          const reconciled = await storage.reconcileAltegioBookingIdentity(existing.id, altClientId);
          console.log(`[ALTEGIO-SYNC-IDENTITY] Booking ${existing.id}: altegio_client_id=${altClientId}, newClient=${reconciled?.isNewClient}`);
          didUpdate = true;
        } else if (existing.altegioClientId && (didUpdate || newApptTime !== existingApptTime)) {
          await storage.reconcileAltegioBookingIdentity(existing.id);
        }

        if (clientPhone && !existing.normalizedPhone) {
          await handlePhoneAppearedLater(existing.id, clientPhone);
          didUpdate = true;
        }

        const canTransitionToCompleted =
          appt.attendance === 1 &&
          (existing.status === "scheduled" || existing.status === "ready_to_complete" || existing.status === "payment_pending");
        if (canTransitionToCompleted) {
          await storage.updateBooking(existing.id, {
            status: "completed",
            visitTrustWeight: 1.0,
            updatedFrom: "altegio",
          });
          console.log(`[ALTEGIO-SYNC-STATUS] Booking ${existing.id} (${existing.customerName}): status ${existing.status} → completed (attendance=1 from Altegio, weight=1.0 cash/unknown)`);
          didUpdate = true;
          if (opts?.onCompleted) {
            await opts.onCompleted(existing.id, { staffId: appt.staff_id, companyId: appt.company_id });
          }
        } else if (existing.status === "completed" && appt.attendance === 1 && opts?.onCompleted && didUpdate) {
          await opts.onCompleted(existing.id, { staffId: appt.staff_id, companyId: appt.company_id });
        }

        if (didUpdate) {
          updated++;
        } else {
          skipped++;
        }
        continue;
      }

      let specialistId: number | null = null;
      if (appt.staff_id) {
        let effectiveStaffId = appt.staff_id;
        let effectiveCompanyId = appt.company_id;
        const alias = STAFF_ID_ALIASES[appt.staff_id];
        if (alias) {
          effectiveStaffId = alias.primaryStaffId;
          effectiveCompanyId = alias.primaryCompanyId;
        }
        const matched = effectiveCompanyId
          ? connectedSpecialists.find((s: any) => s.altegioStaffId === effectiveStaffId && s.altegioCompanyId === effectiveCompanyId)
          : null;
        const fallback = matched || connectedSpecialists.find((s: any) => s.altegioStaffId === effectiveStaffId);
        if (fallback) specialistId = fallback.id;
      }

      if (!specialistId) {
        if (appt.company_id === 28196 || appt.staff_id === 2879303) {
          console.log(`[ALTEGIO-SYNC-SKIP] No matched specialist for appt=${appt.id} staff_id=${appt.staff_id} company_id=${appt.company_id} client=${appt.client?.name} date=${appt.datetime}`);
        }
        skipped++;
        continue;
      }

      const appointmentTime = new Date(appt.datetime);
      const clientName = appt.client?.name || "Клиент Altegio";
      const clientPhone = appt.client?.phone || "";
      const altClientId = appt.client?.id ? Number(appt.client.id) : null;

      try {
        const identity = await resolveClientIdentity({
          altegioClientId: altClientId,
          phone: clientPhone || null,
          customerName: clientName,
          specialistId,
        });
        let status: "scheduled" | "completed" = "scheduled";
        if (appt.attendance === 1) status = "completed";

        const { booking: newBooking, created } = await storage.createAltegioBooking({
          specialistId,
          customerName: clientName,
          customerPhone: clientPhone || null,
          appointmentTime,
          altegioAppointmentId: appt.id,
          altegioStaffId: appt.staff_id || null,
          altegioClientId: identity.altegioClientId,
          normalizedPhone: identity.normalizedPhone,
          status,
        });
        if (!created) {
          console.log(`[ALTEGIO-SYNC-APPTS] Appointment ${appt.id} was created concurrently as booking ${newBooking.id}`);
          skipped++;
          continue;
        }
        if (status === "completed" && opts?.onCompleted) {
          await opts.onCompleted(newBooking.id, { staffId: appt.staff_id, companyId: appt.company_id });
        }
        imported++;
      } catch (err: any) {
        errors.push(`appt ${appt.id}: ${err.message}`);
      }
    }
    if (errors.length === errorsBefore) {
      await db.transaction(async tx => {
      await tx.insert(appConfig).values({ key: cursorKey, value: cycleStarted.toISOString() })
        .onConflictDoUpdate({ target: appConfig.key, set: { value: cycleStarted.toISOString() },
          setWhere: sql`${appConfig.value} < ${cycleStarted.toISOString()}` });
      await tx.insert(appConfig).values({key: coverageKey, value: coverage})
        .onConflictDoUpdate({target: appConfig.key, set: {value: coverage}});
      });
    }
  }

  // Retry interrupted completion side-effects independently of the external cursor.
  // Narrow IDs only; never rebuild links for successfully processed historical visits.
  if (opts?.onCompleted) {
    const retries = await pool.query<{id:number}>(`
      SELECT b.id FROM bookings b
      WHERE b.altegio_appointment_id IS NOT NULL AND b.status='completed'
        AND b.appointment_time >= now()-interval '2 days' AND NOT b.has_review
        AND b.review_eligibility IS DISTINCT FROM false
        AND b.invalid_phone IS DISTINCT FROM true
        AND (b.client_id IS NOT NULL OR nullif(b.customer_phone,'') IS NOT NULL OR nullif(b.normalized_phone,'') IS NOT NULL)
        AND NOT EXISTS (SELECT 1 FROM magic_links m WHERE m.booking_id=b.id)
      ORDER BY b.appointment_time,b.id`);
    for (const b of retries.rows) await opts.onCompleted(b.id);
  }
  console.log(`[ALTEGIO-SYNC-APPTS] Complete: ${imported} imported, ${updated} updated, ${skipped} skipped, ${errors.length} errors`);
  try {
    const history = await backfillPendingAltegioHistories(1);
    if (history.ready > 0 || history.unavailable > 0) {
      console.log(`[ALTEGIO-HISTORY] cycle: ready=${history.ready}, unavailable=${history.unavailable}`);
    }
  } catch (historyError: any) {
    console.error(`[ALTEGIO-HISTORY] Backfill cycle failed: ${historyError.message}`);
  }

  return { imported, updated, skipped, errors };
}

export async function deleteAltegioAppointment(
  altegioAppointmentId: number,
  companyId: number | null,
): Promise<{ success: boolean; error?: string }> {
  const config = getConfig();
  if (!config) return { success: false, error: "not_configured" };

  const locationId = companyId || config.companyId;
  try {
    const response = await fetch(`${ALTEGIO_BASE_URL}/record/${locationId}/${altegioAppointmentId}`, {
      method: "DELETE",
      headers: getHeaders(config),
    });
    if (response.status === 204 || response.ok) return { success: true };
    let errorMsg = `HTTP ${response.status}`;
    try { const result = await response.json(); errorMsg = result?.meta?.message || errorMsg; } catch {}
    return { success: false, error: errorMsg };
  } catch (err: any) {
    return { success: false, error: err.message };
  }
}


function partnerOnlyHeaders() {
  const partnerToken = process.env.ALTEGIO_PARTNER_TOKEN || getConfig()?.partnerToken;
  if (!partnerToken) throw new Error("ALTEGIO_PARTNER_TOKEN missing");
  return {
    "Accept": "application/vnd.api.v2+json",
    "Content-Type": "application/json",
    "Authorization": `Bearer ${partnerToken}`,
  };
}

/**
 * Creates a client record via the public online-booking API (partner token only).
 * Not wired to any route yet. Altegio rejects missing email in practice, so a
 * technical address is substituted. record_hash is required later to cancel.
 */
export async function createAltegioRecord(params: {
  locationId: number; staffId: number; serviceId: number; datetime: string;
  phone: string; fullname: string; email?: string | null; bookingId?: number;
}): Promise<{ recordId: number; recordHash: string }> {
  const digits = params.phone.replace(/\D/g, "");
  const email = params.email?.trim() || `noreply+${digits}@rateus.kz`;
  const response = await fetch(`${ALTEGIO_BASE_URL}/book_record/${params.locationId}`, {
    method: "POST",
    headers: partnerOnlyHeaders(),
    signal: AbortSignal.timeout(20000),
    body: JSON.stringify({
      phone: digits, fullname: params.fullname, email,
      appointments: [{ id: 1, services: [params.serviceId], staff_id: params.staffId, datetime: params.datetime }],
    }),
  });
  const body: any = await response.json().catch(() => null);
  const created = Array.isArray(body?.data) ? body.data[0] : null;
  if (!response.ok || !body?.success || !created?.record_id || !created?.record_hash) {
    throw new Error(`Altegio book_record failed: HTTP ${response.status} ${body?.meta?.message || ""}`.trim());
  }
  const recordId = Number(created.record_id);
  const recordHash = String(created.record_hash);
  if (params.bookingId != null) {
    await db.update(bookings)
      .set({ altegioAppointmentId: recordId, altegioRecordHash: recordHash, altegioStaffId: params.staffId })
      .where(eq(bookings.id, params.bookingId));
  }
  return { recordId, recordHash };
}

/** Cancels a record created by createAltegioRecord (client method; location DELETE returns 403). */
export async function cancelAltegioRecord(recordId: number, recordHash: string): Promise<void> {
  const response = await fetch(`${ALTEGIO_BASE_URL}/user/records/${recordId}/${encodeURIComponent(recordHash)}`, {
    method: "DELETE",
    headers: partnerOnlyHeaders(),
    signal: AbortSignal.timeout(20000),
  });
  if (!response.ok) throw new Error(`Altegio cancel failed: HTTP ${response.status}`);
}


async function partnerGet(path: string): Promise<any> {
  const r = await fetch(`${ALTEGIO_BASE_URL}/${path}`, { headers: partnerOnlyHeaders(), signal: AbortSignal.timeout(15000) });
  const body: any = await r.json().catch(() => null);
  if (!r.ok || !body?.success) {
    throw Object.assign(new Error(`Altegio ${path.split("/")[0]}: HTTP ${r.status} ${body?.meta?.message || ""}`.trim()), { status: r.status });
  }
  return body.data;
}

export interface BookableService { id: number; title: string; priceMin: number | null; priceMax: number | null; durationMinutes: number | null }
export async function fetchBookableServices(locationId: number, staffId: number): Promise<BookableService[]> {
  const data = await partnerGet(`book_services/${locationId}?staff_id=${staffId}`);
  const services = data?.services ?? (Array.isArray(data) ? data : []);
  return services.filter((s: any) => s?.id && s?.title).map((s: any) => ({
    id: Number(s.id), title: String(s.title),
    priceMin: s.price_min ?? null, priceMax: s.price_max ?? null,
    durationMinutes: s.seance_length ? Math.round(Number(s.seance_length) / 60) : null,
  }));
}
export async function fetchBookableDates(locationId: number, staffId: number, serviceId: number): Promise<string[]> {
  const data = await partnerGet(`book_dates/${locationId}?staff_id=${staffId}&service_ids[]=${serviceId}`);
  return Array.isArray(data?.booking_dates) ? data.booking_dates.map(String) : [];
}
export async function fetchBookableTimes(locationId: number, staffId: number, serviceId: number, date: string): Promise<Array<{ time: string; datetime: string }>> {
  const data = await partnerGet(`book_times/${locationId}/${staffId}/${date}?service_ids[]=${serviceId}`);
  return (Array.isArray(data) ? data : []).map((t: any) => ({ time: String(t.time), datetime: String(t.datetime) }));
}

export interface BookableStaff { id: number; name: string; specialization: string | null; avatar: string | null; bookable: boolean }
/** Public staff list of a location (partner token only). Hidden/fired staff are not returned by Altegio. */
export async function fetchBookableStaff(locationId: number): Promise<BookableStaff[]> {
  const data = await partnerGet(`book_staff/${locationId}`);
  return (Array.isArray(data) ? data : []).filter((s: any) => s?.id && s?.name).map((s: any) => ({
    id: Number(s.id), name: String(s.name),
    specialization: s.specialization ? String(s.specialization) : null,
    avatar: s.avatar_big || s.avatar || null,
    bookable: s.bookable !== false,
  }));
}
