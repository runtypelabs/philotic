import { z } from "zod";

// Both transports count the final encoded JSON, including the envelope.
export const SYNC_MAX_EVENTS = 32;
export const SYNC_MAX_BYTES = 448 * 1024;
const key = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[^\x00-\x1f]+$/)
  .refine((x) => x === x.trim());
const instance = z.string().regex(/^[0-9a-f]{32}$/);
const id = z.string().regex(/^[0-9a-f]{64}$/);

export const syncIdentitySchema = z.strictObject({
  version: z.literal(1),
  serverId: instance,
  principal: key.refine((s) => !s.startsWith("human:")),
});

export const syncEventSchema = z.discriminatedUnion("op", [
  z.strictObject({ op: z.literal("withdraw"), id }),
  z.strictObject({
    op: z.literal("put"),
    id,
    harness: key,
    sourceId: key,
    sessionId: key,
    role: z.enum(["user", "assistant", "tool_call", "tool_result", "tool"]),
    body: z.string().min(1).max(60000),
    createdAt: z.iso.datetime({ offset: true }),
  }),
]);

const envelope = syncIdentitySchema.extend({
  project: key,
  deviceId: instance,
  batchId: z.uuid(),
});

export const syncReceiptSchema = envelope.extend({
  accepted: z.int().min(1).max(SYNC_MAX_EVENTS),
});

export const syncBatchSchema = envelope
  .extend({
    events: z.array(syncEventSchema).min(1).max(SYNC_MAX_EVENTS),
  })
  .refine(
    ({ events }) => new Set(events.map((e) => e.id)).size === events.length,
    "Duplicate sync event",
  )
  .refine(
    (batch) =>
      new TextEncoder().encode(JSON.stringify(batch)).byteLength <=
      SYNC_MAX_BYTES,
    "Batch too large",
  );

export type SyncIdentity = z.infer<typeof syncIdentitySchema>;
export type SyncEvent = z.infer<typeof syncEventSchema>;
export type SyncBatch = z.infer<typeof syncBatchSchema>;
export type SyncReceipt = z.infer<typeof syncReceiptSchema>;
export type SyncRoute = SyncIdentity & {
  deviceId: string;
  project: string;
  url: string;
  state: "enabled" | "paused" | "disabled";
  generation: string;
  mode: "manual" | "auto";
  enrollment: string;
};
