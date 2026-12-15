import type { Db } from "./supabase";

export type SharePointVersionSyncArgs = {
  documentId: string;
  versionId: string;
  storagePath: string;
  filename: string;
  forceNewFile?: boolean;
};

export type SharePointVersionSyncResult =
  | {
      ok: true;
      filename: string;
      webUrl: string | null;
      created: boolean;
    }
  | {
      ok: false;
      kind: "skipped" | "conflict" | "unavailable";
      detail: string;
    };

type SyncFn = (
  db: Db,
  args: SharePointVersionSyncArgs,
) => Promise<SharePointVersionSyncResult>;

/**
 * Documents records a version, then asks integrations to copy that file into
 * SharePoint. The documents module cannot import the integrations facade,
 * because that facade already imports the documents facade. Integrations
 * registers the implementation when it loads.
 */
export class SharePointVersionSync {
  private static impl: SyncFn | null = null;

  static register(fn: SyncFn): void {
    SharePointVersionSync.impl = fn;
  }

  static async save(
    db: Db,
    args: SharePointVersionSyncArgs,
  ): Promise<SharePointVersionSyncResult> {
    const fn = SharePointVersionSync.impl;
    if (!fn) {
      throw new Error("SharePoint version sync is not registered");
    }
    return fn(db, args);
  }
}
