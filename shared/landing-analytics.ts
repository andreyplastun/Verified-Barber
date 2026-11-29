import { z } from "zod";

export const attributionSchema = z.object({
  source: z.string().max(200).optional(),
  medium: z.string().max(200).optional(),
  campaign: z.string().max(200).optional(),
  content: z.string().max(200).optional(),
});
export const landingMetadataSchema = z.object({
  utm: attributionSchema.optional(),
  placement: z.enum(["hero", "bottom", "catalog", "login", "nav", "claim", "direct"]).optional(),
  page: z.enum(["/specialists", "/create-profile", "/login"]).optional(),
  step: z.enum(["phone", "code", "find", "create", "pending"]).optional(),
  query: z.string().max(60).optional(),
  visitId: z.string().max(64).optional(),
  elapsedMs: z.number().finite().nonnegative().optional(),
  activeSeconds: z.number().finite().min(0).max(604800).optional(),
  scrollDepth: z.union([z.literal(0), z.literal(25), z.literal(50), z.literal(75), z.literal(100)]).optional(),
  exitReason: z.enum(["hidden", "pagehide", "navigation"]).optional(),
});
