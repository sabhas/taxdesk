import { z } from 'zod';

/**
 * Platform-operations contracts (TD-006, TD-014).
 *
 * These schemas validate CI and operator reports, not public API payloads. They
 * live in `@taxdesk/platform` (not `@taxdesk/shared`) for the same reason the
 * migration contracts live in `@taxdesk/database`: CI and recovery evidence must
 * never leak into the API or browser bundles.
 */

/** Short operator-facing label. Rejects control characters and very long values. */
export const SafeLabelSchema = z
  .string()
  .min(1)
  .max(80)
  .regex(/^[A-Za-z0-9][A-Za-z0-9 .,:;/_@+-]*$/);

/** UTC ISO-8601 timestamp. Evidence timestamps are always UTC. */
export const EvidenceTimestampSchema = z.iso.datetime();

/**
 * Live database posture. Every field is a boolean observation from the
 * connection string or a database query; no credential or host name is stored.
 */
export const DatabasePrivilegesSchema = z
  .object({
    tlsInUse: z.boolean(),
    connectionRequiresTls: z.boolean(),
    roleIsSuperuser: z.boolean(),
    roleCanCreateDatabases: z.boolean(),
    roleCanCreateRoles: z.boolean(),
    roleCanReplicate: z.boolean(),
    roleBypassesRowLevelSecurity: z.boolean(),
    roleOwnsDatabase: z.boolean(),
    /** Owns a table, schema, function or other object in the database (TD-015). */
    roleOwnsObjects: z.boolean(),
  })
  .strict();

export type DatabasePrivileges = z.infer<typeof DatabasePrivilegesSchema>;

/** One named pass/fail check emitted by any platform gate. */
export const CheckResultSchema = z
  .object({
    id: z
      .string()
      .min(1)
      .max(80)
      .regex(/^[A-Z][A-Z0-9_]*$/),
    passed: z.boolean(),
    detail: z.string().min(1).max(300),
  })
  .strict();

export type CheckResult = z.infer<typeof CheckResultSchema>;

/** Common machine-readable report shape printed by every platform CLI command. */
export const CheckReportSchema = z
  .object({
    check: z.string().min(1),
    ok: z.boolean(),
    checks: z.array(CheckResultSchema),
    failed: z.array(z.string()),
  })
  .strict();

export type CheckReport = z.infer<typeof CheckReportSchema>;
