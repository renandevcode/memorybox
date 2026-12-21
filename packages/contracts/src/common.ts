import { z } from 'zod';

export const SCHEMA_VERSION = 1 as const;
export const SchemaVersionSchema = z.literal(SCHEMA_VERSION);
export type SchemaVersion = z.infer<typeof SchemaVersionSchema>;

export const ULID_REGEX = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
export const UlidSchema = z.string().regex(ULID_REGEX, 'Invalid ULID format');
export type Ulid = z.infer<typeof UlidSchema>;

export const UUID_V7_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export const UuidV7Schema = z.string().regex(UUID_V7_REGEX, 'Invalid UUIDv7 format');
export type UuidV7 = z.infer<typeof UuidV7Schema>;

export const EventIdSchema = z.union([UlidSchema, UuidV7Schema]);
export type EventId = z.infer<typeof EventIdSchema>;

export const IsoUtcDatetimeSchema = z.string().datetime({ offset: true });
export type IsoUtcDatetime = z.infer<typeof IsoUtcDatetimeSchema>;

export const CommitShaSchema = z
  .string()
  .regex(/^[0-9a-f]{7,40}$/i, 'Commit SHA must be 7 to 40 hexadecimal characters');
export type CommitSha = z.infer<typeof CommitShaSchema>;

export const ContentHashSchema = z
  .string()
  .regex(/^sha256:[0-9a-f]{64}$/, 'Hash must be formatted as sha256:<64 lowercase hex chars>');
export type ContentHash = z.infer<typeof ContentHashSchema>;

export const GATE_STATUSES = ['passed', 'failed', 'errored', 'skipped'] as const;
export const GateStatusSchema = z.enum(GATE_STATUSES);
export type GateStatus = z.infer<typeof GateStatusSchema>;
