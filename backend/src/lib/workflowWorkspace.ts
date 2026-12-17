import { checkWorkflowAccess } from "./access";
import { teamOrgIdOf, teamOrgIdsAmong } from "./personalOrgs";
import { chunkArray } from "./arrays";
import { SharedWorkflowTrust } from "./sharedWorkflowTrust";
import type { Db } from "./supabase";
import { PERSONAL_WORKSPACE, workspaceMatches } from "./workspace";

/**
 * Whether this workflow may run here, and as whose words.
 * "creator" is the running user's own private instructions.
 * "template" may run, but it is a colleague's template.
 */
export async function workflowUseInWorkspace(
  db: Db,
  workflowId: string,
  userId: string,
  userEmail: string | null | undefined,
  workspace: string,
): Promise<false | "creator" | "template"> {
  const access = await checkWorkflowAccess(workflowId, userId, userEmail, db);
  if (
    !access.ok ||
    !workspaceMatches(workspace, await teamOrgIdOf(db, access.workflow.org_id))
  )
    return false;
  return SharedWorkflowTrust.isOwnInstructions({
    isCreator: access.isCreator,
    creatorAuthored: access.workflow.creator_authored === true,
    visibility: access.workflow.visibility,
  })
    ? "creator"
    : "template";
}

/** Authorization and placement are independent requirements. */
export async function canUseWorkflowInWorkspace(
  db: Db,
  workflowId: string,
  userId: string,
  userEmail: string | null | undefined,
  workspace: string,
): Promise<boolean> {
  return (await workflowUseInWorkspace(db, workflowId, userId, userEmail, workspace)) !== false;
}

/** Full records for execution and pickers, using the ordinary access-aware RPC. */
export async function listWorkspaceWorkflows<T extends { id: string; org_id?: string | null }>(
  db: Db,
  args: {
    userId: string;
    userEmail?: string | null;
    type?: string | null;
    workspace: string;
  },
): Promise<T[]> {
  const rows: T[] = [];
  // Continue until empty, since PostgREST may cap a page below our requested size.
  for (let offset = 0; ; ) {
    const { data, error } = await db.rpc("get_workflows_overview", {
      p_user_id: args.userId,
      p_user_email: args.userEmail?.trim().toLowerCase() || null,
      p_type: args.type ?? null,
      p_scope: "all",
      p_limit: 1000,
      p_offset: offset,
      p_search_term: null,
      p_sort_key: "created",
      p_sort_direction: "desc",
      p_practice: null,
      p_language: null,
      p_jurisdiction: null,
      p_workspace: args.workspace || PERSONAL_WORKSPACE,
    });
    if (error) throw new Error("Failed to load workspace workflows");
    const page = (data ?? []) as T[];
    if (!page.length) return rows;
    // The RPC is the authoritative access verdict. Rechecking every row
    // serially repeats that verdict (and still cannot prevent revocation
    // immediately afterwards). Execution endpoints recheck at use time.
    // Placement remains separate: normalize legacy personal organisations
    // in bounded batches rather than querying each workflow's organisation.
    const teamIds = new Set<string>();
    const orgIds = [...new Set(page.flatMap(row => row.org_id ? [row.org_id] : []))];
    for (const batch of chunkArray(orgIds, 50)) {
      for (const id of await teamOrgIdsAmong(db, batch)) teamIds.add(id);
    }
    rows.push(...page.filter(row => workspaceMatches(
      args.workspace || PERSONAL_WORKSPACE,
      row.org_id && teamIds.has(row.org_id) ? row.org_id : null,
    )));
    offset += page.length;
  }
}
