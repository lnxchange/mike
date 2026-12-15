import { afterEach, describe, expect, it } from "vitest";
import type { Db } from "../supabase";
import { SharePointVersionSync } from "../sharePointVersionSync";

const db = {} as Db;
const args = {
  documentId: "doc",
  versionId: "ver",
  storagePath: "path",
  filename: "Clause.docx",
};

describe("SharePointVersionSync", () => {
  afterEach(() => {
    SharePointVersionSync.register(async () => ({
      ok: false,
      kind: "skipped",
      detail: "reset",
    }));
  });

  it("calls the registered implementation", async () => {
    SharePointVersionSync.register(async () => ({
      ok: true,
      filename: "Clause.docx",
      webUrl: null,
      created: true,
    }));
    await expect(SharePointVersionSync.save(db, args)).resolves.toEqual({
      ok: true,
      filename: "Clause.docx",
      webUrl: null,
      created: true,
    });
  });

  it("fails closed when nothing has registered", async () => {
    (SharePointVersionSync as unknown as { impl: null }).impl = null;
    await expect(SharePointVersionSync.save(db, args)).rejects.toThrow(
      "SharePoint version sync is not registered",
    );
  });
});
