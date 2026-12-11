import { z } from "zod";
import { ALGORITHM_KINDS } from "@riddhisc/gatekeeper-core";

const positiveInt = z.number().int().positive();

export const SubjectSchema = z
  .object({
    type: z.enum(["ip", "api_key", "user", "composite"]),
    value: z.string().max(256),
    parts: z.record(z.string().max(256)).optional(),
  })
  .strict();

export const CheckRequestSchema = z
  .object({
    subject: SubjectSchema,
    route: z.string().min(1).max(512),
    method: z.string().min(1).max(16),
    plan: z.string().max(64).optional(),
    cost: positiveInt.max(10_000).optional(),
    challengeToken: z.string().max(2048).optional(),
  })
  .strict();

export const VerifyChallengeRequestSchema = z
  .object({
    subject: SubjectSchema,
    route: z.string().min(1).max(512),
    method: z.string().min(1).max(16),
    turnstileToken: z.string().min(1).max(2048),
  })
  .strict();

export const ReleaseRequestSchema = z.object({ lease: z.string().min(1).max(512) }).strict();

const PenaltySchema = z
  .object({
    challengeAfter: z.number().int().min(0).default(0),
    banAfter: z.number().int().min(0).default(0),
    decayMs: positiveInt.default(600_000),
    banLadderMs: z.array(positiveInt).default([]),
  })
  .refine(
    (p) => p.banAfter === 0 || p.banLadderMs.length > 0,
    "banLadderMs required when banAfter > 0",
  )
  .refine(
    (p) => p.banAfter === 0 || p.challengeAfter < p.banAfter,
    "challengeAfter must be < banAfter",
  );

const RuleSchema = z
  .object({
    id: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
    routes: z.array(z.string().min(1)).min(1),
    methods: z.array(z.string().transform((m) => m.toUpperCase())).optional(),
    algorithm: z.enum(ALGORITHM_KINDS),
    limit: positiveInt,
    windowMs: positiveInt.default(60_000),
    burst: z.number().int().min(0).default(0),
    leaseTtlMs: positiveInt.default(30_000),
    penalty: PenaltySchema.default({}),
    mode: z.enum(["enforce", "dry_run"]).optional(),
    monthlyQuota: positiveInt.optional(),
    plans: z
      .record(z.object({ limit: positiveInt.optional(), monthlyQuota: positiveInt.optional() }))
      .optional(),
    challenge: z.object({ multiplier: z.number().min(1).max(100) }).optional(),
  })
  .strict();

const ListEntrySchema = z
  .object({ type: z.enum(["ip", "api_key", "user"]), value: z.string().min(1).max(256) })
  .strict();

export const ProjectConfigSchema = z
  .object({
    id: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
    name: z.string(),
    version: positiveInt,
    failMode: z.enum(["open", "closed"]).default("open"),
    trustedProxyDepth: z.number().int().min(0).max(10).default(1),
    allowlist: z.array(ListEntrySchema).default([]),
    denylist: z.array(ListEntrySchema).default([]),
    rules: z.array(RuleSchema),
  })
  .strict();

export const RulesFileSchema = z.object({ projects: z.array(ProjectConfigSchema) }).strict();
