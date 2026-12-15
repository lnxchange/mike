import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "../../../lib/supabase";

const here = dirname(fileURLToPath(import.meta.url));

const signed = vi.hoisted(() => vi.fn(async (path: string) => `https://files.example.test/${path}?sig=test`));

vi.mock("../../../lib/storage", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../lib/storage")>()),
  getSignedUrl: signed,
}));

import { saveSyncedMatterVersionToSharePoint } from "../integrations.service";
import { SharePointVersionSync } from "../../../lib/sharePointVersionSync";

const FILER_KEY = "filer-function-test-value";

function query(data: unknown) {
  const q: Record<string, unknown> = {};
  const chain = () => q;
  for (const method of ["select", "eq", "not", "is", "order", "limit", "update"]) {
    q[method] = chain;
  }
  q.maybeSingle = async () => ({ data, error: null });
  q.then = (resolve: (value: unknown) => unknown, reject: (reason: unknown) => unknown) =>
    Promise.resolve({ data: null, error: null }).then(resolve, reject);
  return q;
}

function dbFor(versionRow: unknown): Db {
  const rows: Record<string, unknown> = {
    documents: {
      id: "doc-1",
      project_id: "proj-1",
      external_provider: "sharepoint",
      external_item_id: "item-doc",
      external_ctag: "ctag-doc",
    },
    projects: { cm_number: "263441" },
    document_versions: versionRow,
  };
  return {
    from(table: string) {
      return query(rows[table] ?? null);
    },
  } as unknown as Db;
}

const args = {
  documentId: "doc-1",
  versionId: "ver-1",
  storagePath: "users/actor/doc-1/clause.docx",
  filename: "Clause.docx",
};

describe("SharePoint version sync reaches the filer unchanged", () => {
  const calls: Array<{ url: string; body: unknown; functionKey: string | null }> = [];

  beforeEach(() => {
    calls.length = 0;
    signed.mockClear();
    process.env.FILER_BASE_URL = "https://filer.example.test";
    process.env.FILER_FUNCTION_KEY = FILER_KEY;
    process.env.MATTER_SYNC_ORG_ID = "org-matter-sync";
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      const headers = new Headers(init.headers);
      calls.push({
        url: String(url),
        body: JSON.parse(String(init.body)),
        functionKey: headers.get("x-functions-key"),
      });
      return new Response(
        JSON.stringify({
          itemId: "sp-item",
          ctag: "ctag-new",
          name: "Clause.docx",
          webUrl: "https://sharepoint.example.test/dr",
          created: true,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    delete process.env.FILER_BASE_URL;
    delete process.env.FILER_FUNCTION_KEY;
    delete process.env.MATTER_SYNC_ORG_ID;
  });

  it("posts the same push body through the direct call and the registered hook", async () => {
    const db = dbFor({ external_item_id: "item-ver", external_ctag: "ctag-ver" });
    const direct = await saveSyncedMatterVersionToSharePoint(db, args);
    const hooked = await SharePointVersionSync.save(db, args);

    expect(direct).toEqual(hooked);
    expect(direct).toEqual({
      ok: true,
      filename: "Clause.docx",
      webUrl: "https://sharepoint.example.test/dr",
      created: true,
    });
    expect(calls).toHaveLength(2);
    expect(calls[0]).toEqual(calls[1]);
    expect(calls[0].url).toBe("https://filer.example.test/api/colleague");
    expect(calls[0].functionKey).toBe(FILER_KEY);
    expect(calls[0].body).toEqual({
      action: "push",
      projectId: "proj-1",
      matterNumber: "263441",
      filename: "Clause.docx",
      sourceUrl: "https://files.example.test/users/actor/doc-1/clause.docx?sig=test",
      externalItemId: "item-ver",
      externalCtag: "ctag-ver",
    });
    expect(process.env.FILER_FUNCTION_KEY).toBe(FILER_KEY);
    expect(process.env.FILER_BASE_URL).toBe("https://filer.example.test");
  });

  it("omits the stored SharePoint item when forceNewFile is set, on both paths", async () => {
    const db = dbFor({ external_item_id: "item-ver", external_ctag: "ctag-ver" });
    const withForce = { ...args, forceNewFile: true };
    await saveSyncedMatterVersionToSharePoint(db, withForce);
    await SharePointVersionSync.save(db, withForce);
    expect(calls[0].body).toEqual(calls[1].body);
    expect(calls[0].body).toMatchObject({
      action: "push",
      externalItemId: "",
      externalCtag: "",
      filename: "Clause.docx",
    });
  });

  it("skips the filer when SharePoint sync is not configured", async () => {
    delete process.env.FILER_BASE_URL;
    delete process.env.FILER_FUNCTION_KEY;
    delete process.env.MATTER_SYNC_ORG_ID;
    const db = dbFor(null);
    const direct = await saveSyncedMatterVersionToSharePoint(db, args);
    const hooked = await SharePointVersionSync.save(db, args);
    expect(direct).toEqual({
      ok: false,
      kind: "skipped",
      detail: "SharePoint sync is not configured.",
    });
    expect(hooked).toEqual(direct);
    expect(calls).toHaveLength(0);
  });
});

describe("SharePoint version sync call sites", () => {
  function source(relativePath: string): string {
    return readFileSync(resolve(here, relativePath), "utf8");
  }

  it("still fires on the same document, edit and upload triggers", () => {
    const edits = source("../../documents/documents.edits.ts");
    const versions = source("../../documents/documents.versions.ts");
    const uploads = source("../../uploads/uploads.processing.ts");

    expect(edits).toContain("if (mode === \"accept\" && doc.current_version_id)");
    expect(edits).toContain("storagePath: latestPath");
    expect(versions.match(/SharePointVersionSync\.save\(db,/g)).toHaveLength(2);
    expect(versions).toContain("filename: filename.value");
    expect(versions).toContain("forceNewFile");
    expect(uploads.match(/saveSyncedMatterVersionToSharePoint\(db,/g)).toHaveLength(3);
    expect(uploads).toContain("if (!external)");
    expect(uploads).toContain("storagePath: sourcePath");
  });
});
