import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

// Upstream 20261215_03 enables RLS, with no policies, on the backend-only
// tables. This fork already did that in 20260921_05, under the workflow names
// these tables have here (skills are workflows). service_role bypasses RLS,
// so the backend's reads and writes are unchanged. The test locks that shape:
// a later edit that drops the enable, or adds a policy, fails here.
const TABLES = [
  "chat_messages",
  "chats",
  "document_edits",
  "document_versions",
  "documents",
  "hidden_workflows",
  "library_folders",
  "mike_workflow_assets",
  "mike_workflows",
  "project_subfolders",
  "projects",
  "tabular_cells",
  "tabular_review_chat_messages",
  "tabular_review_chats",
  "tabular_reviews",
  "user_profiles",
  "workflow_addons",
  "workflow_shares",
  "workflows",
] as const;

const repoRoot = path.resolve(__dirname, "../../..");
const read = (relative: string) =>
  readFileSync(path.join(repoRoot, relative), "utf8");

describe("backend-only tables have RLS and no policies", () => {
  const schema = read("backend/schema.sql");
  const migration = read("backend/migrations/20260921_05_backend_table_rls.sql");

  it("enables row level security on each listed table", () => {
    for (const table of TABLES) {
      expect(schema).toContain(
        `alter table public.${table} enable row level security`,
      );
      expect(migration).toContain(`'${table}'`);
    }
  });

  it("adds no policy, so anon and authenticated stay denied", () => {
    expect(migration).not.toMatch(/create policy/i);
    for (const table of TABLES) {
      expect(schema).not.toMatch(
        new RegExp(`create policy[\\s\\S]{0,400}on public\\.${table}\\b`, "i"),
      );
    }
  });
});
