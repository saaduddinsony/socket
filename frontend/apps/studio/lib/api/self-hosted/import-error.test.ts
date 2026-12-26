import { describe, expect, it } from "vitest";

import { explainImportError, FULL_BACKUP_MESSAGE } from "./import-error";

describe("explainImportError", () => {
  it.each([
    'psql:<stdin>:226: ERROR:  type "aal_level" already exists',
    'ERROR:  schema "auth" already exists',
    'ERROR:  relation "storage.buckets" already exists',
  ])("says what to do with a full backup: %s", (message) => {
    expect(explainImportError(message)).toBe(FULL_BACKUP_MESSAGE);
  });

  it.each([
    'ERROR:  relation "public.orders" already exists',
    'ERROR:  syntax error at or near "selec"',
    "Failed to restore the file",
  ])("leaves other errors as they are: %s", (message) => {
    expect(explainImportError(message)).toBe(message);
  });
});
