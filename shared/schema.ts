import { pgTable, text, serial, integer, boolean, timestamp, uuid, pgEnum, real, uniqueIndex, jsonb } from "drizzle-orm/pg-core";
import { createInsertSchema } from "drizzle-zod";
import { z } from "zod";
import { claimPhoneSchema } from "./claim-phone";
import { relations } from "drizzle-orm";
import { sql } from "drizzle-orm";

// === ENUMS ===

export const specialistCategoryEnum = pgEnum("specialist_category", [
  "barber",
  "manicure", 
  "cosmetology",
  "doctor",
  "trainer",
  "auto_service"
]);

export const specialistStatusEnum = pgEnum("specialist_status", [
  "pending",  // Waiting for activation (new signup or manual review)
  "active"    // Visible in public listings
]);

export const claimStatusEnum = pgEnum("claim_status", [
  "pending",
  "approved",
  "rejected"
]);

// Category labels for UI display (Russian)
export const categoryLabels: Record<string, string> = {
  barber: "Барбер",
  manicure: "Маникюр",
  cosmetology: "Косметология",
  doctor: "Врач",
  trainer: "Тренер",
  auto_service: "Автосервис"
};

// === TABLE DEFINITIONS ===

export const users = pgTable("users", {
  id: uuid("id").primaryKey().default(sql`gen_random_uuid()`),
  email: text("email").notNull().unique(),
  acquisition: jsonb("acquisition").$type<{ source?: string; medium?: string; campaign?: string; content?: string }>(),
  role: text("role", { enum: ["client", "specialist", "admin"] }).default("client").notNull(),
  specialistId: integer("specialist_id"),
  onboardingCompleted: boolean("onboarding_completed").default(false).notNull(),
  onboardingSeenClient: boolean("onboarding_seen_client").default(false).notNull(),
  onboardingSeenPro: boolean("onboarding_seen_pro").default(false).notNull(),
  // Soft activation: chosen onboarding scenario (altegio | manual | browse)
  onboardingPath: text("onboarding_path"),
  onboardingPathChosenAt: timestamp("onboarding_path_chosen_at"),
  // Notification channel preference (in_app | push). Only in_app used now.
  notificationChannel: text("notification_channel").default("in_app").notNull(),
  createdAt: timestamp("created_at").defaultNow(),
});

// Specialist activation state: progress through profile-completion steps.
// Source of truth for activation; supersedes users.onboardingPath (kept for back-compat).
export const specialistActivation = pgTable("specialist_activation", {
  id: serial("id").primaryKey(),
  userId: uuid("user_id").notNull().unique(),
  selectedPath: text("selected_path"), // 'altegio' | 'manual' | 'browse' | null
  completedSteps: text("completed_steps").default("{}").notNull(), // JSON string
  activationScore: integer("activation_score").default(0).notNull(),
  completedAt: timestamp("completed_at"),
  dismissedAt: timestamp("dismissed_at"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

export const specialists = pgTable("specialists", {
  id: serial("id").primaryKey(),
  name: text("name").notNull(),
  specialty: text("specialty").notNull(), // e.g., "Senior Barber"
  bio: text("bio").notNull(),
  imageUrl: text("image_url").notNull(),
  rating: text("rating").default("0").notNull(),
  reviewCount: integer("review_count").default(0).notNull(),
  averageRating: real("average_rating").default(0).notNull(),
  trustedRating: real("trusted_rating").default(0).notNull(),
  trustedReviewsCount: integer("trusted_reviews_count").default(0).notNull(),
  validReviewCount: integer("valid_review_count").default(0).notNull(),
  // If false, specialist is hidden from clients
  isActive: boolean("is_active").default(true).notNull(),
  // Signup status: pending = waiting for activation, active = visible
  status: specialistStatusEnum("status").default("active").notNull(),
  // Phone number for contact (required for self-signup)
  phone: text("phone"),
  // Location / place of service (free text, e.g. "ТЦ Мега, 2 этаж")
  serviceLocation: text("service_location"),
  // Category & Subcategory
  category: specialistCategoryEnum("category").default("barber").notNull(),
  subcategory: text("subcategory"), // Optional, e.g. "dermatology", "fitness"
  // Location fields
  city: text("city").default("Алматы").notNull(),
  country: text("country").default("KZ").notNull(), // Country code: 'KZ' (Казахстан) | 'UZ' (Узбекистан)
  district: text("district"), // Optional, e.g. "Бостандыкский район"
  locationNote: text("location_note"), // Private note, not public address
  workAddress: text("work_address"), // Address entered by specialist
  workLat: real("work_lat"), // Latitude (geocoded or from GPS)
  workLng: real("work_lng"), // Longitude (geocoded or from GPS)
  workLocationUpdatedAt: timestamp("work_location_updated_at"), // Last time work location was changed
  // Kaspi tipping fields
  kaspiPhone: text("kaspi_phone"), // Phone number for Kaspi tips (nullable)
  tipsEnabled: boolean("tips_enabled").default(false).notNull(), // Whether tips are enabled
  // Onboarding analytics timestamps
  tipsEnabledAt: timestamp("tips_enabled_at"), // When tips were first enabled
  tipsSkippedAt: timestamp("tips_skipped_at"), // When "Skip" was clicked during onboarding
  tipsOnboardingCompletedAt: timestamp("tips_onboarding_completed_at"), // When tips onboarding was completed
  // Referral tracking (who invited this specialist)
  referredBySpecialistId: integer("referred_by_specialist_id"), // ID of specialist who shared invite link
  // Base service pricing
  baseServiceName: text("base_service_name"),
  baseServicePrice: integer("base_service_price"),
  // Profile ownership - links specialist to their user account
  ownerUserId: uuid("owner_user_id"), // References users.id - set when profile is claimed
  verifiedVisitScore: integer("verified_visit_score").default(0).notNull(),
  refundRate: integer("refund_rate").default(0).notNull(),
  altegioStaffId: integer("altegio_staff_id"), // Altegio team member ID
  altegioCompanyId: integer("altegio_company_id"), // Altegio location/company ID
  altegioConnectionStatus: text("altegio_connection_status").default("disconnected"), // 'connected' | 'error' | 'disconnected'
  altegioHistoryStatus: text("altegio_history_status", { enum: ["unknown", "pending", "ready", "unavailable"] }).default("unknown").notNull(),
  altegioHistoryCheckedAt: timestamp("altegio_history_checked_at"),
  altegioHistoryError: text("altegio_history_error"),
  // Booking channels — used by "Записаться" button with priority: bookingUrl → whatsapp → instagram → phone
  bookingUrl: text("booking_url"), // Universal booking widget URL (Altegio, YClients, custom — any https link)
  whatsapp: text("whatsapp"), // Phone number specifically for WhatsApp contact (digits, any format)
  instagram: text("instagram"), // Instagram handle or full URL
  firstReviewCelebrated: boolean("first_review_celebrated").default(false).notNull(),
  // Motivational celebration system (barbershop-themed milestone animations)
  ratingFormedCelebrated: boolean("rating_formed_celebrated").default(false).notNull(), // "rating appeared" (3 trusted reviews) shown
  celebrationSeenReviewCount: integer("celebration_seen_review_count").default(0).notNull(), // reviewCount at last celebration sync (count milestones)
  celebrationSeenRating: real("celebration_seen_rating").default(0).notNull(), // trustedRating at last sync (detect up/down)
  celebrationPeakRating: real("celebration_peak_rating").default(0).notNull(), // highest trustedRating ever (new record)
  slug: text("slug"), // URL-friendly identifier e.g. "andreybarber"
});

export const bookings = pgTable("bookings", {
  id: serial("id").primaryKey(),
  specialistId: integer("specialist_id").notNull(),
  clientId: uuid("client_id"),
  customerName: text("customer_name").notNull(),
  customerPhone: text("customer_phone"),
  customerEmail: text("customer_email"),
  appointmentTime: timestamp("appointment_time").notNull(),
  status: text("status", { enum: ["scheduled", "ready_to_complete", "payment_pending", "payment_requested", "completed", "cancelled"] }).default("scheduled").notNull(),
  hasReview: boolean("has_review").default(false).notNull(),
  altegioAppointmentId: integer("altegio_appointment_id"),
  /** Needed to cancel a record created via book_record (client-side DELETE /user/records). */
  altegioRecordHash: text("altegio_record_hash"),
  altegioStaffId: integer("altegio_staff_id"),
  updatedFrom: text("updated_from"),
  altegioSyncStatus: text("altegio_sync_status"),
  altegioSyncError: text("altegio_sync_error"),
  altegioRetryCount: integer("altegio_retry_count").default(0),
  altegioLastRetryAt: timestamp("altegio_last_retry_at"),
  paymentStatus: text("payment_status", { enum: ["unpaid", "paid", "refunded"] }).default("unpaid").notNull(),
  paymentReceivedAt: timestamp("payment_received_at"),
  refundDetectedAt: timestamp("refund_detected_at"),
  reviewEligibility: boolean("review_eligibility"),
  reviewEligibilityReason: text("review_eligibility_reason"),
  readyToCompleteAt: timestamp("ready_to_complete_at"),
  paymentRequestedAt: timestamp("payment_requested_at"),
  completionType: text("completion_type", { enum: ["with_payment", "with_review"] }),
  visitTrustWeight: real("visit_trust_weight"),
  notCompletedAt: timestamp("not_completed_at"),
  externalPaymentId: text("external_payment_id"),
  altegioOperationId: text("altegio_operation_id"),
  altegioClientId: integer("altegio_client_id"),
  isNewClient: boolean("is_new_client").default(false),
  firstVisitStatus: text("first_visit_status", { enum: ["unknown", "confirmed_new", "confirmed_returning"] }).default("unknown").notNull(),
  normalizedPhone: text("normalized_phone"),
  bookingSource: text("booking_source", { enum: ["specialist_manual", "altegio", "client_app"] }),
  invalidPhone: boolean("invalid_phone").default(false),
  visitConfirmationEligible: boolean("visit_confirmation_eligible").default(false).notNull(),
  visitConfirmationToken: text("visit_confirmation_token"),
  manualPresenceVersion: integer("manual_presence_version"),
  durationMinutes: integer("duration_minutes"),
  visitConfirmationStatus: text("visit_confirmation_status", {
    enum: ["pending", "confirmed", "declined", "expired", "superseded"],
  }),
  visitConfirmationSentAt: timestamp("visit_confirmation_sent_at"),
  visitConfirmationRespondedAt: timestamp("visit_confirmation_responded_at"),
  visitConfirmationExpiresAt: timestamp("visit_confirmation_expires_at"),
  visitConfirmationPostponedAt: timestamp("visit_confirmation_postponed_at"),
  visitConfirmationPostponedFor: timestamp("visit_confirmation_postponed_for"),
  price: integer("price"),
  createdAt: timestamp("created_at").defaultNow(),
});

export const manualPresenceSessions = pgTable("manual_presence_sessions", {
  token: text("token").primaryKey(),
  bookingId: integer("booking_id").notNull().references(() => bookings.id, { onDelete: "cascade" }),
  data: jsonb("data").notNull(),
});

export const altegioClientHistory = pgTable("altegio_client_history", {
  id: serial("id").primaryKey(),
  specialistId: integer("specialist_id").notNull(),
  altegioClientId: integer("altegio_client_id").notNull(),
  firstAppointmentAt: timestamp("first_appointment_at").notNull(),
  firstAltegioAppointmentId: integer("first_altegio_appointment_id").notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
}, (table) => ({
  specialistClientUnique: uniqueIndex("altegio_client_history_specialist_client_uniq")
    .on(table.specialistId, table.altegioClientId),
}));

export const reviews = pgTable("reviews", {
  id: serial("id").primaryKey(),
  bookingId: integer("booking_id").notNull(), // Verified visit link
  specialistId: integer("specialist_id").notNull(),
  clientId: uuid("client_id"), // References users.id - copied from booking
  rating: integer("rating").notNull(), // 1-5
  comment: text("comment"), // Optional text comment
  triggers: text("triggers").array(), // Quick feedback chips selected by user
  customerName: text("customer_name").notNull(), // Snapshot from booking
  isFinalized: boolean("is_finalized").default(false).notNull(),
  // Simple privacy: if true, name is hidden from everyone (master + clients)
  hiddenName: boolean("hidden_name").default(false).notNull(),
  // Anti-fraud fields (soft, non-blocking)
  normalizedText: text("normalized_text"), // Normalized review text for comparison
  isRatingLimited: boolean("is_rating_limited").default(false).notNull(), // If true, doesn't count for "Сформированный рейтинг"
  ratingLimitReason: text("rating_limit_reason"), // Internal: duplicate_text, similar_text, new_account, frequency, expired
  source: text("source").default("app").notNull(), // 'app' or 'magic_link' - how the review was submitted
  // Legacy fields (kept for backwards compatibility)
  publishReview: boolean("publish_review").default(true).notNull(),
  showName: boolean("show_name").default(false).notNull(),
  isPrivate: boolean("is_private").default(false).notNull(),
  isPublicName: boolean("is_public_name").default(false).notNull(),
  priceMismatch: boolean("price_mismatch").default(false).notNull(),
  finalizedAt: timestamp("finalized_at"),
  editableUntil: timestamp("editable_until"),
  internalState: text("internal_state"),
  createdAt: timestamp("created_at").defaultNow(),
});

export const specialistPhotos = pgTable("specialist_photos", {
  id: serial("id").primaryKey(),
  specialistId: integer("specialist_id").notNull(),
  photoUrl: text("photo_url").notNull(),
  photoType: text("photo_type", { enum: ["avatar", "work"] }).notNull(), // avatar or work gallery
  storagePath: text("storage_path").notNull(), // Supabase storage path for deletion
  createdAt: timestamp("created_at").defaultNow(),
});

// Magic links for passwordless review access via WhatsApp
export const magicLinks = pgTable("magic_links", {
  id: serial("id").primaryKey(),
  token: text("token").notNull().unique(), // Random secure token
  shortCode: integer("short_code"), // Short numeric code for friendly URLs (1-9999, cycles)
  userId: uuid("user_id"), // References users.id - nullable for phone-only clients
  bookingId: integer("booking_id").notNull(), // References bookings.id
  specialistId: integer("specialist_id").notNull(), // References specialists.id
  customerPhone: text("customer_phone"), // Phone for phone-only magic links (no account)
  expiresAt: timestamp("expires_at").notNull(), // Valid for 48 hours
  usedAt: timestamp("used_at"), // Null until used
  createdAt: timestamp("created_at").defaultNow(),
  openedAt: timestamp("opened_at"), // For metrics: when link was first opened
  reviewSubmittedAt: timestamp("review_submitted_at"), // For metrics: when review was submitted
  isFollowup: boolean("is_followup").default(false).notNull(), // True if this is a follow-up (second) message
});

// Analytics events for magic links tracking
export const analyticsEvents = pgTable("analytics_events", {
  id: uuid("id").primaryKey().default(sql`gen_random_uuid()`),
  metadata: jsonb("metadata").$type<Record<string, unknown>>(),
  eventType: text("event_type").notNull(), // 'magic_link_opened', 'review_screen_loaded'
  magicLinkId: integer("magic_link_id"), // References magic_links.id
  bookingId: integer("booking_id"), // References bookings.id
  specialistId: integer("specialist_id"), // References specialists.id
  sentAt: timestamp("sent_at"), // When magic link was sent
  userAgent: text("user_agent"), // Full user agent string
  deviceType: text("device_type"), // 'mobile' or 'desktop'
  source: text("source").default("whatsapp"), // Source of the link
  anonId: text("anon_id"), // Anonymous browser id (localStorage) for unique-visitor counting
  createdAt: timestamp("created_at").defaultNow(),
});

// Tips events for analytics and statistics
export const tipsEvents = pgTable("tips_events", {
  id: uuid("id").primaryKey().default(sql`gen_random_uuid()`),
  reviewId: integer("review_id"), // References reviews.id (nullable - tip can be shown before review created)
  specialistId: integer("specialist_id").notNull(), // References specialists.id
  tipsShownAt: timestamp("tips_shown_at"), // When tips screen was shown
  tipsConfirmedAt: timestamp("tips_confirmed_at"), // When user clicked "I transferred"
  tipsSkipped: boolean("tips_skipped").default(false), // If user skipped tips
  tipsAmountSelected: integer("tips_amount_selected"), // Amount selected by user
  createdAt: timestamp("created_at").defaultNow(),
});

// Claim requests for profile ownership
export const claimRequests = pgTable("claim_requests", {
  id: serial("id").primaryKey(),
  specialistId: integer("specialist_id").notNull(),
  phone: text("phone").notNull(),
  status: claimStatusEnum("status").default("pending").notNull(),
  claimToken: text("claim_token"),
  tokenExpiresAt: timestamp("token_expires_at"),
  tokenUsedAt: timestamp("token_used_at"),
  resolvedAt: timestamp("resolved_at"),
  createdAt: timestamp("created_at").defaultNow(),
});

// === RELATIONS ===
export const usersRelations = relations(users, ({ one }) => ({
  specialist: one(specialists, {
    fields: [users.specialistId],
    references: [specialists.id],
  }),
}));

export const specialistsRelations = relations(specialists, ({ many, one }) => ({
  bookings: many(bookings),
  reviews: many(reviews),
  photos: many(specialistPhotos),
  user: one(users),
}));

export const specialistPhotosRelations = relations(specialistPhotos, ({ one }) => ({
  specialist: one(specialists, {
    fields: [specialistPhotos.specialistId],
    references: [specialists.id],
  }),
}));

export const magicLinksRelations = relations(magicLinks, ({ one }) => ({
  user: one(users, {
    fields: [magicLinks.userId],
    references: [users.id],
  }),
  booking: one(bookings, {
    fields: [magicLinks.bookingId],
    references: [bookings.id],
  }),
  specialist: one(specialists, {
    fields: [magicLinks.specialistId],
    references: [specialists.id],
  }),
}));

export const bookingsRelations = relations(bookings, ({ one }) => ({
  specialist: one(specialists, {
    fields: [bookings.specialistId],
    references: [specialists.id],
  }),
  client: one(users, {
    fields: [bookings.clientId],
    references: [users.id],
  }),
}));

export const reviewsRelations = relations(reviews, ({ one }) => ({
  specialist: one(specialists, {
    fields: [reviews.specialistId],
    references: [specialists.id],
  }),
  booking: one(bookings, {
    fields: [reviews.bookingId],
    references: [bookings.id],
  }),
  client: one(users, {
    fields: [reviews.clientId],
    references: [users.id],
  }),
}));

export const tipsEventsRelations = relations(tipsEvents, ({ one }) => ({
  review: one(reviews, {
    fields: [tipsEvents.reviewId],
    references: [reviews.id],
  }),
  specialist: one(specialists, {
    fields: [tipsEvents.specialistId],
    references: [specialists.id],
  }),
}));

export const analyticsEventsRelations = relations(analyticsEvents, ({ one }) => ({
  magicLink: one(magicLinks, {
    fields: [analyticsEvents.magicLinkId],
    references: [magicLinks.id],
  }),
  booking: one(bookings, {
    fields: [analyticsEvents.bookingId],
    references: [bookings.id],
  }),
  specialist: one(specialists, {
    fields: [analyticsEvents.specialistId],
    references: [specialists.id],
  }),
}));

// === SCHEMAS ===

export const insertSpecialistSchema = createInsertSchema(specialists).omit({ 
  id: true, 
  reviewCount: true, 
  averageRating: true,
  validReviewCount: true,
  trustedRating: true,
  trustedReviewsCount: true,
  firstReviewCelebrated: true,
  ratingFormedCelebrated: true,
  celebrationSeenReviewCount: true,
  celebrationSeenRating: true,
  celebrationPeakRating: true,
});

export type CreateSpecialistRequest = z.infer<typeof insertSpecialistSchema>;

// Schema for specialist self-signup (minimal required fields)
export const specialistSignupSchema = z.object({
  attribution: z.object({
    source: z.string().max(200).optional(),
    medium: z.string().max(200).optional(),
    campaign: z.string().max(200).optional(),
    content: z.string().max(200).optional(),
  }).optional(),
  name: z.string().min(2, "Имя должно быть не менее 2 символов"),
  email: z.string().email("Введите корректный email"),
  password: z.string().min(6, "Пароль должен быть не менее 6 символов"),
  category: z.enum(["barber", "manicure", "cosmetology", "doctor", "trainer", "auto_service"]),
  subcategory: z.string().optional(),
  city: z.string().default("Алматы"),
  country: z.enum(["KZ", "UZ"]).default("KZ"),
  serviceLocation: z.string().min(1, "Укажите место приёма"),
  phone: z.string().trim().regex(/^\+?[\d\s\-()]{10,18}$/, "Введите корректный номер WhatsApp"),
  consentReviews: z.boolean().refine((val) => val === true, "Необходимо согласие на отзывы"),
  // Optional, explicit opt-in for passing profile/contact data to AssistBot
  // after the specialist account and profile are created.
  assistbotConnectionConsent: z.boolean().default(false),
  referredBySpecialistId: z.number().optional(),
});

export type SpecialistSignupRequest = z.infer<typeof specialistSignupSchema>;

export const insertBookingSchema = createInsertSchema(bookings).omit({ 
  id: true, 
  status: true, 
  hasReview: true, 
  visitConfirmationEligible: true,
  manualPresenceVersion: true,
  durationMinutes: true,
  visitConfirmationToken: true,
  visitConfirmationStatus: true,
  visitConfirmationSentAt: true,
  visitConfirmationRespondedAt: true,
  visitConfirmationExpiresAt: true,
  createdAt: true 
});

// Extended schema for admin booking creation with email lookup
export const adminCreateBookingSchema = z.object({
  specialistId: z.number(),
  customerName: z.string(),
  customerPhone: z.string().nullable().optional(),
  customerEmail: z.string().email(),
  appointmentTime: z.string().or(z.date()),
});

export const insertReviewSchema = createInsertSchema(reviews).omit({ 
  id: true, 
  createdAt: true,
  customerName: true // We'll take this from the booking
});

export const insertUserSchema = createInsertSchema(users).omit({
  id: true,
  createdAt: true,
});

export const claimRequestsRelations = relations(claimRequests, ({ one }) => ({
  specialist: one(specialists, {
    fields: [claimRequests.specialistId],
    references: [specialists.id],
  }),
}));

export const claimRequestSchema = z.object({
  specialistId: z.number().int().positive(),
  phone: claimPhoneSchema,
});

export type CreateClaimRequest = z.infer<typeof claimRequestSchema>;

// === EXPLICIT API TYPES ===

export type User = typeof users.$inferSelect;
export type Specialist = typeof specialists.$inferSelect;
export type Booking = typeof bookings.$inferSelect;
export const appConfig = pgTable("app_config", {
  key: text("key").primaryKey(),
  value: text("value").notNull(),
});

// A specialist's request to have their booking WhatsApp number connected by
// AssistBot.  An order being accepted by AssistBot is deliberately not the
// same thing as a connected account; provider_order_id only proves that the
// request was accepted.
export const assistbotConnectionRequests = pgTable("assistbot_connection_requests", {
  id: serial("id").primaryKey(),
  specialistId: integer("specialist_id").notNull().references(() => specialists.id),
  // Production users.id is UUID; keep this aligned with the startup DDL and
  // avoid the historical text-vs-UUID mismatch used by older claim helpers.
  ownerUserId: uuid("owner_user_id").notNull().references(() => users.id),
  normalizedPhone: text("normalized_phone").notNull(),
  providerLogin: text("provider_login").notNull(),
  status: text("status", {
    enum: [
      "pending_partner_configuration",
      "pending_submission",
      "submitting",
      "pending_provider",
      "provider_error",
      "submission_unknown",
      "superseded",
    ],
  }).default("pending_partner_configuration").notNull(),
  providerOrderId: integer("provider_order_id"),
  errorCode: text("error_code"),
  errorMessage: text("error_message"),
  consentScope: text("consent_scope").notNull(),
  consentVersion: text("consent_version").notNull(),
  consentedAt: timestamp("consented_at").notNull(),
  submittedAt: timestamp("submitted_at"),
  supersededAt: timestamp("superseded_at"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

export const waMessages = pgTable("wa_messages", {
  id: serial("id").primaryKey(),
  bookingId: integer("booking_id").notNull(),
  specialistId: integer("specialist_id").notNull(),
  customerPhone: text("customer_phone").notNull(),
  customerName: text("customer_name").notNull(),
  specialistName: text("specialist_name").notNull(),
  reviewLink: text("review_link").notNull(),
  messageType: text("message_type", { enum: ["primary", "reminder", "visit_confirmation"] }).notNull(),
  status: text("status", { enum: ["queued", "sending", "sent", "failed", "skipped"] }).default("queued").notNull(),
  templateIndex: integer("template_index").notNull(),
  messageText: text("message_text").notNull(),
  attempts: integer("attempts").default(0).notNull(),
  maxAttempts: integer("max_attempts").default(2).notNull(),
  scheduledAt: timestamp("scheduled_at").notNull(),
  deadline: timestamp("deadline"),
  sendingStartedAt: timestamp("sending_started_at"),
  sentAt: timestamp("sent_at"),
  lastError: text("last_error"),
  skipReason: text("skip_reason"),
  assistbotMessageId: text("assistbot_message_id"),
  dedupeKey: text("dedupe_key").unique(),
  priority: integer("priority").default(0).notNull(),
  deliveryStatus: text("delivery_status"),
  deliveryReceivedAt: timestamp("delivery_received_at"),
  deliveryRaw: text("delivery_raw"),
  createdAt: timestamp("created_at").defaultNow(),
});

export const waOptOuts = pgTable("wa_opt_outs", {
  id: serial("id").primaryKey(),
  phone: text("phone").notNull().unique(),
  createdAt: timestamp("created_at").defaultNow(),
});

// Codes embedded in client-initiated WhatsApp enquiries. The clear-text code is
// never stored; an authenticated incoming message atomically binds its sender.
export const whatsappEnquiries = pgTable("whatsapp_enquiries", {
  id: serial("id").primaryKey(),
  specialistId: integer("specialist_id").notNull(),
  codeHash: text("code_hash").notNull().unique(),
  requesterHash: text("requester_hash").notNull(),
  status: text("status", { enum: ["issued", "bound", "expired", "cancelled"] }).default("issued").notNull(),
  senderPhone: text("sender_phone"),
  incomingMessageId: text("incoming_message_id"),
  bookingId: integer("booking_id"),
  timerStartedAt: timestamp("timer_started_at"),
  confirmationDueAt: timestamp("confirmation_due_at"),
  issuedAt: timestamp("issued_at").defaultNow().notNull(),
  codeExpiresAt: timestamp("code_expires_at").notNull(),
  isAdminTest: boolean("is_admin_test").default(false).notNull(),
  adminUserId: text("admin_user_id"),
  testDelaySeconds: integer("test_delay_seconds"),
  connectedRecipientPhone: text("connected_recipient_phone"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

export const specialistVisitConfirmationDecisions = pgTable("specialist_visit_confirmation_decisions", {
  id: serial("id").primaryKey(),
  specialistId: integer("specialist_id"),
  bookingId: integer("booking_id"),
  decision: text("decision", { enum: ["confirmed", "ignored"] }).notNull(),
  reason: text("reason").notNull(),
  classifierVersion: text("classifier_version").notNull(),
  candidateCount: integer("candidate_count").default(0).notNull(),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

// Re-engagement nudges sent to specialists (profile completion / first visit /
// reactivation). Separate from wa_messages (which is review-request, booking-bound).
export const specialistReminders = pgTable("specialist_reminders", {
  id: serial("id").primaryKey(),
  specialistId: integer("specialist_id").notNull(),
  // Present for one-shot, user-requested claim approval notifications. It lets
  // the dispatcher verify that the exact claim is still usable before sending.
  claimRequestId: integer("claim_request_id"),
  phone: text("phone").notNull(),
  reminderType: text("reminder_type", { enum: ["claim_ownership", "claim_approved", "claim_invite", "profile_incomplete", "no_first_visit", "uncompleted_visits", "inactive"] }).notNull(),
  status: text("status", { enum: ["queued", "sending", "sent", "failed", "skipped"] }).default("queued").notNull(),
  messageText: text("message_text").notNull(),
  // Idempotency key (specialistId:type:periodBucket). Unique → guards against
  // duplicate sends across overlapping scans or multiple app instances.
  dedupeKey: text("dedupe_key").unique(),
  scheduledAt: timestamp("scheduled_at").defaultNow().notNull(),
  sendingStartedAt: timestamp("sending_started_at"),
  sentAt: timestamp("sent_at"),
  lastError: text("last_error"),
  skipReason: text("skip_reason"),
  assistbotMessageId: text("assistbot_message_id"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

// Diagnostic log of every incoming Altegio webhook hit (even rejected/skipped),
// so we can verify whether events actually arrive and where they are dropped.
export const altegioWebhookLog = pgTable("altegio_webhook_log", {
  id: serial("id").primaryKey(),
  receivedAt: timestamp("received_at").defaultNow(),
  resource: text("resource"),
  status: text("status"),
  eventType: text("event_type"),
  companyId: integer("company_id"),
  staffId: integer("staff_id"),
  appointmentId: integer("appointment_id"),
  clientPhone: text("client_phone"),
  matchedSpecialistId: integer("matched_specialist_id"),
  outcome: text("outcome"),
  signaturePresent: boolean("signature_present"),
  rawBody: text("raw_body"),
});

export const locations = pgTable("locations", {
  id: serial("id").primaryKey(),
  name: text("name").notNull(),
  lat: real("lat").notNull(),
  lng: real("lng").notNull(),
  radius: integer("radius").default(150).notNull(),
  city: text("city"),
  address: text("address"),
  createdAt: timestamp("created_at").defaultNow(),
});

export const specialistLocations = pgTable("specialist_locations", {
  id: serial("id").primaryKey(),
  specialistId: integer("specialist_id").notNull(),
  locationId: integer("location_id").notNull(),
  createdAt: timestamp("created_at").defaultNow(),
});

export const reviewGeodata = pgTable("review_geodata", {
  id: serial("id").primaryKey(),
  reviewId: integer("review_id").notNull(),
  bookingId: integer("booking_id").notNull(),
  lat: real("lat"),
  lng: real("lng"),
  distanceMeters: real("distance_meters"),
  geoStatus: text("geo_status", { enum: ["ok", "no_permission", "error", "timeout"] }).notNull(),
  geoWeight: real("geo_weight").default(0.5).notNull(),
  textWeight: real("text_weight").default(1.0).notNull(),
  textWeightReason: text("text_weight_reason"),
  newWeight: real("new_weight").default(1.0).notNull(),
  repeatWeight: real("repeat_weight").default(1.0).notNull(),
  finalWeight: real("final_weight").default(1.0).notNull(),
  reviewSource: text("review_source", { enum: ["altegio", "manual"] }).default("manual").notNull(),
  locationId: integer("location_id"),
  ipAddress: text("ip_address"),
  capturedAt: timestamp("captured_at").defaultNow(),
  createdAt: timestamp("created_at").defaultNow(),
});

export const legalConsents = pgTable("legal_consents", {
  id: serial("id").primaryKey(),
  userId: text("user_id"),
  documentType: text("document_type", { enum: ["terms", "privacy", "offer"] }).notNull(),
  documentVersion: text("document_version").notNull(),
  ipAddress: text("ip_address"),
  consentedAt: timestamp("consented_at").defaultNow().notNull(),
});

export const LEGAL_DOCUMENT_VERSIONS = {
  terms: "1.0",
  privacy: "1.0",
  offer: "1.0",
} as const;

export type Location = typeof locations.$inferSelect;
export type SpecialistLocation = typeof specialistLocations.$inferSelect;
export type ReviewGeodata = typeof reviewGeodata.$inferSelect;
export type LegalConsent = typeof legalConsents.$inferSelect;

export type Review = typeof reviews.$inferSelect;
export type SpecialistPhoto = typeof specialistPhotos.$inferSelect;
export type MagicLink = typeof magicLinks.$inferSelect;
export type ClaimRequest = typeof claimRequests.$inferSelect;
export type TipsEvent = typeof tipsEvents.$inferSelect;
export type AnalyticsEvent = typeof analyticsEvents.$inferSelect;
export type AppConfig = typeof appConfig.$inferSelect;
export type AssistbotConnectionRequest = typeof assistbotConnectionRequests.$inferSelect;
export type WaMessage = typeof waMessages.$inferSelect;
export type WaOptOut = typeof waOptOuts.$inferSelect;
export type SpecialistVisitConfirmationDecision = typeof specialistVisitConfirmationDecisions.$inferSelect;
export type SpecialistReminder = typeof specialistReminders.$inferSelect;

export type CreateBookingRequest = z.infer<typeof insertBookingSchema>;
export type CreateReviewRequest = z.infer<typeof insertReviewSchema>;

export type SpecialistWithReviews = Specialist & {
  recentReviews?: Review[];
};

// === RATING THEME (seasonal swap of the star icon, e.g. footballs during the World Cup) ===
export const ratingTheme = pgTable("rating_theme", {
  id: serial("id").primaryKey(),
  enabled: boolean("enabled").notNull().default(false),
  iconType: text("icon_type").notNull().default("emoji"), // 'emoji' | 'image'
  emoji: text("emoji"),
  imageUrl: text("image_url"),
  color: text("color").default("#facc15"),
  label: text("label"),
  startDate: timestamp("start_date"),
  endDate: timestamp("end_date"),
  updatedAt: timestamp("updated_at").defaultNow(),
});

export const insertRatingThemeSchema = createInsertSchema(ratingTheme).omit({
  id: true,
  updatedAt: true,
});

export type RatingTheme = typeof ratingTheme.$inferSelect;
export type InsertRatingTheme = z.infer<typeof insertRatingThemeSchema>;


/** Client self-booking through Rateus (Altegio book_record). Consent to WhatsApp is mandatory. */
export const bookingIntents = pgTable("booking_intents", {
  id: serial("id").primaryKey(),
  specialistId: integer("specialist_id").notNull(),
  locationId: integer("location_id").notNull(),
  staffId: integer("staff_id").notNull(),
  serviceId: integer("service_id").notNull(),
  serviceTitle: text("service_title"),
  appointmentTime: timestamp("appointment_time").notNull(),
  customerName: text("customer_name").notNull(),
  phone: text("phone").notNull(),
  waConsentAt: timestamp("wa_consent_at").notNull(),
  ip: text("ip"),
  /** new → booked | failed */
  status: text("status").notNull().default("new"),
  /** true: our user token reads this location, attendance completes the visit; false: presence flow. */
  branchConnected: boolean("branch_connected"),
  altegioRecordId: integer("altegio_record_id"),
  altegioRecordHash: text("altegio_record_hash"),
  bookingId: integer("booking_id"),
  error: text("error"),
  createdAt: timestamp("created_at").defaultNow().notNull(),
});
export type BookingIntent = typeof bookingIntents.$inferSelect;
