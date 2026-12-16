import { DrizzleQueryError } from "drizzle-orm/errors";
import { z } from "zod";

export const storeErrorCodeSchema = z.enum([
  "store_path_rejected", "store_locked", "store_unavailable", "store_corrupt",
  "store_schema_unsupported", "store_schema_mismatch", "store_constraint", "store_io", "store_closed", "row_invalid",
]);
export type StoreErrorCode = z.infer<typeof storeErrorCodeSchema>;

const messages: Record<StoreErrorCode, string> = {
  store_path_rejected: "Run store path rejected.",
  store_locked: "Run store is locked.",
  store_unavailable: "Run store is unavailable.",
  store_corrupt: "Run store is corrupt.",
  store_schema_unsupported: "Run store schema version is unsupported.",
  store_schema_mismatch: "Run store schema does not match.",
  store_constraint: "Run store rejected a write.",
  store_io: "Run store operation failed.",
  store_closed: "Run store is closed.",
  row_invalid: "Run store row is invalid.",
};

export class StoreError extends Error {
  get name() { return "StoreError"; }

  constructor(readonly code: StoreErrorCode) {
    super(messages[code]);
    delete this.stack;
  }
}

export function toStoreError(error: unknown, fallback: StoreErrorCode): StoreError {
  if (error instanceof StoreError) return error;
  const sqlite = error instanceof DrizzleQueryError ? error.cause : error;
  const errcode = sqlite && typeof sqlite === "object" ? Object.getOwnPropertyDescriptor(sqlite, "errcode")?.value : undefined;
  if (typeof errcode !== "number") return new StoreError(fallback);
  switch (errcode & 0xff) {
    case 5:
    case 6: return new StoreError("store_locked");
    case 11:
    case 26: return new StoreError("store_corrupt");
    case 14: return new StoreError("store_unavailable");
    case 19: return new StoreError("store_constraint");
    default: return new StoreError("store_io");
  }
}
