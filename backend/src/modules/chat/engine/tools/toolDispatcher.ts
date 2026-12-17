import type { ConnectorApprovalItem, DocumentSearchEvent } from "@mike/contracts";
import { textCardEvent } from "./textCard";
import { renderTableCells } from "./tableCells";
import { internalFailure } from "../../../../lib/serviceResult";
import { workflowUseInWorkspace } from "../../../../lib/workflowWorkspace";
import { AppError } from "../../../../lib/appError";
import { reportError } from "../../../../lib/observability/sentry";
import { safeError } from "../../../../lib/safeError";
import {
  listPlaybooks,
  PlaybookRequestError,
  reviewWithPlaybook,
} from "../../../playbooks/playbooks.service";
import { catalogKeyFromWorkflowId, findCatalogWorkflow } from "../../../../lib/workflowCatalog";
import { teamOrgIdOf } from "../../../../lib/personalOrgs";
import type { ConnectorOwner } from "../../../../lib/connectorOwner";
import {
  isGoogleWorkspaceTool,
  executeGoogleWorkspaceToolCall,
} from "../../../../lib/integrations/googleWorkspace";
import { diagnosticErrorTags } from "../../../../lib/observability/sentryPrivacy";
import { documentSearchFailure } from "./documentSearchErrors";
import {
  createDocumentVersions,
  findDocumentPhrases,
  findDocumentText,
  searchDocumentsSemantic,
} from "../../../documents/documents.service";
import { ragEnabled } from "../../../../lib/rag/embeddingClient";
import {
  getCourtlistenerCases,
  searchCourtlistenerCaseLaw,
  verifyCourtlistenerCitations,
} from "../../../../lib/courtlistener";
import {
  FrlError,
  getLegislationText,
  listVersions,
  searchTitles,
} from "../../../../lib/frl";
import {
  AuEnergyError,
  getEnergyText,
  listEnergyVersions,
  searchEnergyInstruments,
} from "../../../../lib/auEnergy";
import {
  AuVicError,
  getVicLegislationText,
  listVicVersions,
  searchVicLegislation,
} from "../../../../lib/auVicLegislation";
import {
  AuCaseError,
  getAuCase,
  searchAuCases,
} from "../../../../lib/auCaseLaw";
import { officialSourceToolFailure } from "../../../../lib/officialSourceAccess";
import {
  createLegalSourceStore,
  legalSourceAskId,
} from "../../../../lib/legalSourceStore";
import { normalizeCaseDocument } from "../../../../lib/sourceDocuments";
import {
  COURTLISTENER_TOOL_NAMES,
  type CourtlistenerToolEvent,
} from "./courtlistenerTools";
import {
  AU_LEGISLATION_TOOL_NAMES,
  type AuLegislationToolEvent,
  type LegislationCitationEvent,
} from "./auLegislationTools";
import {
  AU_ENERGY_TOOL_NAMES,
  type AuEnergyToolEvent,
} from "./auEnergyTools";
import {
  AU_VIC_LEGISLATION_TOOL_NAMES,
  type AuVicLegislationToolEvent,
} from "./auVicLegislationTools";
import {
  AU_CASE_LAW_TOOL_NAMES,
  type AuCaseLawToolEvent,
} from "./auCaseLawTools";
import { executeMcpToolCall } from "../../../../lib/mcpConnectors";
import { normalizePlanEvent } from "./planTools";
import {
  APPROVAL_UNAVAILABLE_MESSAGE,
  addApprovalItems,
  planConnectorToolCall,
} from "./connectorApprovals";
import { createKeyedLock, type KeyedLock } from "./documentLocks";
import {
  emptyToolCallBatchResult,
  type ToolCallBatchResult,
} from "./toolBatchResult";
import {
  GOOGLE_DRIVE_TOOL_PREFIX,
  executeGoogleDriveToolCall,
} from "../../../../lib/integrations/googleDrive";
import {
  type DocStore,
  type DocIndex,
  type TabularCellStore,
  type WorkflowStore,
  type ToolCall,
  type AskInputItem,
  type AskInputOption,
  type AskInputsEvent,
  devLog,
  resolveDocLabel,
  createDocLabelResolver,
} from "../types";
import { downloadFile, downloadFileIfAvailable, storageKey, uploadFile } from "../../../../lib/storage";
import { convertedPdfKey, docxToPdf } from "../../../../lib/convert";
import { enqueueConversion } from "../../../../lib/queue/conversionQueue";
import {
  contentTypeForDocumentType,
  shouldConvertToPdf,
} from "../../../../lib/documentTypes";
import { buildDownloadUrl } from "../../../../lib/downloadTokens";
import { contentSha256, loadActiveVersion } from "../../../../lib/documentVersions";
import { type EditInput } from "../../../../lib/docxTrackedChanges";
import {
  citationReminder,
  generateDocx,
  generateExcel,
  generatePpt,
  generateImage,
  getTurnReadIdentity,
  duplicateReadDocumentResult,
  clearTurnReadsForDocument,
  readDocumentContent,
  findInDocumentContent,
  findTextMatches,
  runCommentDocument,
  normalizedTextFor,
  runEditDocument,
  runFinalizeDocument,
  safeGeneratedFilename,
  loadCurrentVersionBytes,
  type DocEditedResult,
  type DocFinalizedResult,
  type TurnEditState,
  type TurnReadState,
  type TextMatch,
} from "./documentOps";
import { normalizeInternetMessageId } from "../../../../lib/emailMessage";
import { outlookInnerHtmlFromDraftBody } from "../../../../lib/outlookDraftHtml";
import { microsoftOAuthEnabled } from "../../../../lib/microsoftOAuth";
import { createOutlookDraft } from "../../../integrations/integrations.service";
import { OUTLOOK_DRAFT_TOOL_NAME } from "./outlookDraftTools";
import type {
  OutlookAuthRequiredEvent,
  OutlookDraftCreatedEvent,
  OutlookDraftPreviewEvent,
} from "@mike/contracts";
import {
  generateSpotlightNonce,
  spotlight,
  spotlightFilename,
  spotlightWorkflow,
} from "../contextBuilders";
import {
  cachedCaseOpinionTexts,
  caseCitationEventFromRecord,
  courtlistenerCaseInputFromFetchedCase,
  courtlistenerFetchedCaseMetadata,
  courtlistenerOpinionCount,
  courtlistenerOpinionMetadata,
  recordFromUnknown,
  stringField,
  upsertCourtlistenerCases,
  type CourtlistenerTurnState,
} from "./courtlistenerTurnState";
import {
  getCachedLegislation,
  legislationCitationEventFromRecord,
  upsertAuLegislation,
  versionSummary,
  type AuLegislationTurnState,
} from "./auLegislationTurnState";
import {
  energyCitationEventFromRecord,
  energyVersionSummary,
  upsertAuEnergy,
} from "./auEnergyTurnState";
import {
  upsertAuVicLegislation,
  vicCitationEventFromRecord,
  vicVersionSummary,
} from "./auVicLegislationTurnState";
import {
  caseCitationEventFromAuRecord,
  upsertAuCase,
} from "./auCaseLawTurnState";
import type { Db } from "../../../../lib/supabase";
import { searchLibraryForChat } from "../../../library/library.service";

function asStringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item): item is string => typeof item === "string")
    .map((item) => item.trim())
    .filter(Boolean);
}

async function loadOutlookAttachment(
  rawId: string,
  docStore: DocStore,
  docIndex: DocIndex | undefined,
  db: Db,
): Promise<{ filename: string; contentType: string; bytes: Buffer } | null> {
  const docId = resolveDocLabel(rawId, docStore, docIndex) ?? rawId;
  const stored = docStore.get(docId);
  const indexed = docIndex?.[docId];
  if (!stored && !indexed?.document_id) return null;
  const documentId = indexed?.document_id;
  if (documentId) {
    const loaded = await loadCurrentVersionBytes(documentId, db);
    if (!loaded) return null;
    const filename = stored?.filename ?? indexed?.filename ?? "attachment";
    return {
      filename,
      contentType: contentTypeForDocumentType(
        stored?.file_type ?? documentSuffixFromName(filename),
      ),
      bytes: loaded.bytes,
    };
  }
  if (!stored?.storage_path) return null;
  const raw = await downloadFile(stored.storage_path);
  if (!raw) return null;
  return {
    filename: stored.filename,
    contentType: contentTypeForDocumentType(stored.file_type),
    bytes: Buffer.from(raw),
  };
}

function outlookAttachmentName(
  rawId: string,
  docStore: DocStore,
  docIndex: DocIndex | undefined,
): string | null {
  const docId = resolveDocLabel(rawId, docStore, docIndex) ?? rawId;
  return docStore.get(docId)?.filename ?? docIndex?.[docId]?.filename ?? null;
}

function outlookDocumentId(
  rawId: string,
  docStore: DocStore,
  docIndex: DocIndex | undefined,
): string | null {
  const docId = resolveDocLabel(rawId, docStore, docIndex) ?? rawId;
  return docIndex?.[docId]?.document_id ?? null;
}

function documentSuffixFromName(filename: string) {
  return filename.includes(".")
    ? filename.split(".").pop()!.toLowerCase()
    : "";
}

async function loadFiledInternetMessageId(
  rawId: string,
  docStore: DocStore,
  docIndex: DocIndex | undefined,
  db: Db,
): Promise<string | null> {
  const docId = resolveDocLabel(rawId, docStore, docIndex) ?? rawId;
  const documentId = docIndex?.[docId]?.document_id;
  if (!documentId) return null;
  const { data } = await db
    .from("documents")
    .select("email_internet_message_id")
    .eq("id", documentId)
    .maybeSingle();
  return normalizeInternetMessageId(
    (data as { email_internet_message_id?: string | null } | null)
      ?.email_internet_message_id,
  );
}

/**
 * Report a server-side tool's failure and return what to log for it. The
 * kind is the one issue every tool failure files under; which tool fired is
 * the function name on the frame, not a tag (tool names are not a closed
 * vocabulary). The provider's or database's own error is the cause, so its
 * code reaches Sentry. Log the returned wrapper where the raw error was
 * logged before (the console bridge then recognises the line as already
 * sent); where the log line was a safeError() category, keep it and log at
 * warn level, which the bridge does not forward.
 */
function reportToolFailure(error: unknown, level?: "warning"): AppError {
  const failure =
    error instanceof AppError
      ? error
      : new AppError("chat.tool_failed", "Tool call failed", { cause: error });
  reportError(failure, {
    tags: { component: "chat-stream", operation: "chat.tool" },
    ...(level ? { level } : {}),
  });
  return failure;
}

function sourceMaterialNotice(
  sourceKind: "document" | "library_template" | "workflow_asset" | undefined,
) {
  if (sourceKind === "library_template") {
    return "Source type: Library Template (immutable). If this template will be edited or filled in, call replicate_document with a new_filename and work from the returned copy; reading it for information needs no copy.";
  }
  if (sourceKind === "workflow_asset") {
    return "Source type: Workflow asset (immutable). If this file will be used as a template — edited or filled in — call replicate_document with a new_filename and work from the returned copy; reading it for information needs no copy.";
  }
  return null;
}

function cleanAskInputString(value: unknown, fallback = ""): string {
  const text = typeof value === "string" ? value.trim() : "";
  return text || fallback;
}

function normalizeAskInputsEvent(
  args: Record<string, unknown>,
): AskInputsEvent {
  const rawItems = Array.isArray(args.items) ? args.items : [];
  const items = rawItems
    .map((item, index): AskInputItem | null => {
      if (!item || typeof item !== "object" || Array.isArray(item)) return null;
      const row = item as Record<string, unknown>;
      const id =
        cleanAskInputString(row.id) ||
        `${
          row.kind === "documents"
            ? "documents"
            : row.kind === "text"
              ? "text"
              : row.kind === "multi_choice"
                ? "multi-choice"
                : "choice"
        }-${index + 1}`;
      const responsePrefix = cleanAskInputString(row.response_prefix);

      if (row.kind === "documents") {
        const rawDocumentTypes = Array.isArray(row.document_types)
          ? row.document_types
          : [];
        const documentTypes = rawDocumentTypes
          .filter((type): type is string => typeof type === "string")
          .map((type) => type.trim())
          .filter(Boolean)
          .map((type) => type.slice(0, 300))
          .slice(0, 8);
        return {
          id: id.slice(0, 80),
          kind: "documents",
          document_types: documentTypes,
          ...(responsePrefix
            ? { response_prefix: responsePrefix.slice(0, 200) }
            : {}),
        };
      }

      if (row.kind === "text") {
        const question = cleanAskInputString(
          row.question,
          "Please provide the requested information.",
        );
        return {
          id: id.slice(0, 80),
          kind: "text",
          question: question.slice(0, 500),
          ...(responsePrefix
            ? { response_prefix: responsePrefix.slice(0, 200) }
            : {}),
        };
      }

      const multiChoice = row.kind === "multi_choice";
      const question = cleanAskInputString(
        row.question,
        multiChoice
          ? "Please choose one or more options."
          : "Please choose an option.",
      );
      const rawOptions = Array.isArray(row.options) ? row.options : [];
      const options = rawOptions
        .map((option): AskInputOption | null => {
          if (!option || typeof option !== "object") return null;
          const optionRow = option as Record<string, unknown>;
          const value =
            cleanAskInputString(optionRow.value) ||
            cleanAskInputString(optionRow.label);
          if (!value) return null;
          return {
            value: value.slice(0, 500),
          };
        })
        .filter((option): option is AskInputOption => !!option)
        .slice(0, 8);
      const normalizedOptions =
        options.length > 0 ? options : [{ value: "Continue" }];
      const otherLabel = cleanAskInputString(row.other_label, "Other");
      return {
        id: id.slice(0, 80),
        kind: multiChoice ? "multi_choice" : "choice",
        question: question.slice(0, 500),
        options: normalizedOptions,
        allow_other: row.allow_other !== false,
        other_label: otherLabel.slice(0, 80),
        ...(responsePrefix
          ? { response_prefix: responsePrefix.slice(0, 200) }
          : {}),
      };
    })
    .filter((item): item is AskInputItem => !!item)
    .slice(0, 12);

  return { type: "ask_inputs", event_id: crypto.randomUUID(), items };
}

function requestedCourtlistenerOpinionIds(args: Record<string, unknown>) {
  const rawIds = Array.isArray(args.opinionIds)
    ? args.opinionIds
    : Array.isArray(args.opinion_ids)
      ? args.opinion_ids
      : typeof args.opinionId === "number"
        ? [args.opinionId]
        : typeof args.opinion_id === "number"
          ? [args.opinion_id]
          : [];
  return Array.from(
    new Set(
      rawIds
        .filter((value): value is number => typeof value === "number")
        .filter((value) => Number.isFinite(value) && value > 0)
        .map((value) => Math.floor(value)),
    ),
  );
}

type FindInCaseArgs = {
  clusterId: number | null;
  query: string;
  maxResults: number;
  contextChars: number;
};

function parseFindInCaseArgs(args: Record<string, unknown>): FindInCaseArgs {
  return {
    clusterId:
      typeof args.clusterId === "number" && Number.isFinite(args.clusterId)
        ? Math.floor(args.clusterId)
        : typeof args.cluster_id === "number" &&
            Number.isFinite(args.cluster_id)
          ? Math.floor(args.cluster_id)
          : null,
    query: typeof args.query === "string" ? args.query : "",
    maxResults:
      typeof args.max_results === "number"
        ? Math.max(0, Math.floor(args.max_results))
        : 20,
    contextChars:
      typeof args.context_chars === "number"
        ? Math.max(0, Math.floor(args.context_chars))
        : 160,
  };
}

function findInCaseSearchSummary(
  event: Extract<
    CourtlistenerToolEvent,
    { type: "courtlistener_find_in_case" }
  >,
) {
  return {
    cluster_id: event.cluster_id,
    query: event.query,
    total_matches: event.total_matches,
    case_name: event.case_name,
    citation: event.citation,
    error: event.error,
  };
}

function cachedCaseNotFetchedResult(clusterId: number | null) {
  return {
    ok: false,
    cluster_id: clusterId,
    error:
      "Case has not been fetched in this turn. Call courtlistener_get_cases first.",
  };
}

/**
 * read_workflow's access verdict, once per workflow per turn. The store is
 * built afresh for every turn, so it is the turn's identity: the first
 * read_workflow of a workflow re-checks access (the store's list may be a
 * few seconds old), and a model that reads the same workflow again in that
 * turn reuses the answer instead of repeating the full access check.
 */
const turnWorkflowVerdicts = new WeakMap<WorkflowStore, Map<string, Promise<boolean>>>();
function workflowVerdictForTurn(
  store: WorkflowStore,
  workflowId: string,
  check: () => Promise<boolean>,
): Promise<boolean> {
  let verdicts = turnWorkflowVerdicts.get(store);
  if (!verdicts) {
    verdicts = new Map();
    turnWorkflowVerdicts.set(store, verdicts);
  }
  let verdict = verdicts.get(workflowId);
  if (!verdict) {
    verdict = check();
    verdicts.set(workflowId, verdict);
  }
  return verdict;
}

export async function runToolCalls(
  toolCalls: ToolCall[],
  docStore: DocStore,
  userId: string,
  db: Db,
  write: (s: string) => void,
  workflowStore?: WorkflowStore,
  tabularStore?: TabularCellStore,
  docIndex?: DocIndex,
  turnEditState?: TurnEditState,
  turnReadState?: TurnReadState,
  projectId?: string | null,
  courtlistenerState?: CourtlistenerTurnState,
  apiKeys?: import("../../../../lib/llm").UserApiKeys,
  nonce?: string,
  auLegislationState?: AuLegislationTurnState,
  options: {
    /**
     * The surface can pause for an approval and continue the same turn.
     * Without it, a connector write that needs approval is refused.
     */
    connectorApprovals?: boolean;
    /**
     * The caller's authenticated email, for the per-document write check
     * edit_document runs (direct grants are keyed by email).
     */
    userEmail?: string | null;
    /**
     * The organization the conversation belongs to, if any. A document the
     * assistant creates outside a project is filed under it, so that work
     * done in an organization's workspace stays in that organization.
     */
    orgId?: string | null;
    /** The conversation's model, used by run_playbook for its review. */
    model?: string;
    /**
     * Shared by every runToolCalls of one answer, its subagents' included, so
     * two writes to one document never start from the same version.
     */
    documentLocks?: KeyedLock;
    /** A subagent scoped to its docStore's documents: searches stay inside them. */
    documentsScoped?: boolean;
    /**
     * The turn's abort signal. Calls run one after another, so a turn stopped
     * by Stop or a stream deadline starts none of the batch's remaining tools
     * (their document edits, creations and connector writes included).
     */
    signal?: AbortSignal;
    /**
     * Where to collect the batch's results. They are added as each call
     * completes, so if a later call rejects, the caller still knows which
     * edits, creations and other results already happened.
     */
    results?: ToolCallBatchResult;
    /** Reuse this id so update_plan replaces the card instead of adding one. */
    planEventId?: string;
  } = {},
): Promise<ToolCallBatchResult> {
  // Filled in place as each call completes, so a caller that passed
  // `results` still has what finished when a later call rejects.
  const results = options.results ?? emptyToolCallBatchResult();
  const {
    toolResults,
    docsRead,
    docsFound,
    docsCreated,
    documentSearchEvents,
    docsReplicated,
    workflowsApplied,
    docsEdited,
    askInputsEvents,
    textCardEvents,
    courtlistenerEvents,
    caseCitationEvents,
    mcpEvents,
  } = results;
  const approvalItems: ConnectorApprovalItem[] = [];
  const documentLocks = options.documentLocks ?? createKeyedLock();
  const docsFinalized: DocFinalizedResult[] = [];
  const planEvents: import("@mike/contracts").PlanEvent[] = [];
  const auLegislationEvents: AuLegislationToolEvent[] = [];
  const auEnergyEvents: AuEnergyToolEvent[] = [];
  const auVicLegislationEvents: AuVicLegislationToolEvent[] = [];
  const auCaseLawEvents: AuCaseLawToolEvent[] = [];
  const legislationCitationEvents: LegislationCitationEvent[] = [];
  const outlookEvents: (
    | OutlookDraftPreviewEvent
    | OutlookDraftCreatedEvent
    | OutlookAuthRequiredEvent
  )[] = [];
  const legalSourceStore = createLegalSourceStore(db, {
    userId,
    projectId: projectId ?? null,
  });
  const courtState: CourtlistenerTurnState = courtlistenerState ?? {
    casesByClusterId: new Map(),
  };
  const auState: AuLegislationTurnState = auLegislationState ?? {
    titlesByCacheKey: new Map(),
  };
  const groupedFindInCaseSearches = toolCalls
    .filter((tc) => tc.function.name === COURTLISTENER_TOOL_NAMES.findInCase)
    .map((tc) => {
      let rawArgs: Record<string, unknown> = {};
      try {
        rawArgs = JSON.parse(tc.function.arguments || "{}");
      } catch {
        /* ignore */
      }
      const parsed = parseFindInCaseArgs(rawArgs);
      return {
        cluster_id: parsed.clusterId,
        query: parsed.query,
        total_matches: 0,
      };
    });
  const shouldGroupFindInCase = groupedFindInCaseSearches.length > 1;
  let groupedFindInCaseStarted = false;
  const groupedFindInCaseEvents: Extract<
    CourtlistenerToolEvent,
    { type: "courtlistener_find_in_case" }
  >[] = [];
  // The grouped searches' summary. Kept current in the batch result as each
  // search completes, so a later call's rejection still leaves the finished
  // searches there; at the end of the batch it moves last and is streamed.
  let groupedFindInCaseSummary: CourtlistenerToolEvent | null = null;
  const summarizeGroupedFindInCase = (): CourtlistenerToolEvent => {
    const errors = groupedFindInCaseEvents
      .map((event) => event.error)
      .filter((error): error is string => !!error);
    const summary: CourtlistenerToolEvent = {
      type: "courtlistener_find_in_case",
      cluster_id: null,
      query: "",
      total_matches: groupedFindInCaseEvents.reduce(
        (sum, event) => sum + event.total_matches,
        0,
      ),
      searches: groupedFindInCaseEvents.map(findInCaseSearchSummary),
      ...(errors.length ? { error: errors.join("; ") } : {}),
    };
    if (groupedFindInCaseSummary) {
      courtlistenerEvents.splice(
        courtlistenerEvents.indexOf(groupedFindInCaseSummary),
        1,
      );
    }
    courtlistenerEvents.push(summary);
    groupedFindInCaseSummary = summary;
    return summary;
  };

  const allocateNextDocLabel = (existingLabels: Set<string>): string => {
    let i = 0;
    while (existingLabels.has(`doc-${i}`)) i++;
    const label = `doc-${i}`;
    existingLabels.add(label);
    return label;
  };

  const registerGeneratedDocument = (
    tc: ToolCall,
    result: Record<string, unknown>,
    previewFilename: string,
    fileType: string,
  ) => {
    let newDocLabel: string | null = null;
    if ("filename" in result && "download_url" in result) {
      const dlFilename = result.filename as string;
      const dlUrl = result.download_url as string;
      const documentId = (result as { document_id?: string }).document_id;
      const versionId = (result as { version_id?: string }).version_id;
      const versionNumber =
        (result as { version_number?: number }).version_number ?? null;
      const storagePath = (result as { storage_path?: string }).storage_path;

      if (documentId && storagePath && docIndex) {
        newDocLabel = allocateNextDocLabel(new Set(Object.keys(docIndex)));
        docIndex[newDocLabel] = {
          document_id: documentId,
          filename: dlFilename,
          version_id: versionId ?? null,
          version_number: versionNumber,
        };
        docStore.set(newDocLabel, {
          storage_path: storagePath,
          file_type: fileType,
          filename: dlFilename,
        });
      }

      write(
        `data: ${JSON.stringify({
          type: "doc_created",
          filename: dlFilename,
          download_url: dlUrl,
          document_id: documentId,
          version_id: versionId,
          version_number: versionNumber,
        })}\n\n`,
      );
      docsCreated.push({
        filename: dlFilename,
        download_url: dlUrl,
        document_id: documentId,
        version_id: versionId,
        version_number: versionNumber,
      });
    } else {
      write(
        `data: ${JSON.stringify({ type: "doc_created", filename: previewFilename, download_url: "" })}\n\n`,
      );
    }

    const { download_url, storage_path, ...safeToolResult } = result;
    const toolResultPayload = newDocLabel
      ? {
          ...safeToolResult,
          doc_id: newDocLabel,
          next_required_action: [
            `Before writing your final response, call read_document with doc_id "${newDocLabel}".`,
            `Base your description on the generated document's actual returned text, not on memory of what you intended to generate.`,
            `Do not include download links, URLs, or markdown links to the document in your prose response; the document card is shown automatically by the UI.`,
            `Give a concise description of the generated document and, if you make factual claims about its contents, cite it with [N] markers and a final <CITATIONS> block using doc_id "${newDocLabel}", not any source/template document.`,
          ].join(" "),
        }
      : safeToolResult;
    toolResults.push({
      role: "tool",
      tool_call_id: tc.id,
      content: JSON.stringify(toolResultPayload),
    });
  };

  const searchesOwnDocument = (args: Record<string, unknown>) =>
    args.scope === "document" &&
    !!resolveDocLabel(String(args.doc_id ?? ""), docStore, docIndex);

  // Checked before each call and again right before a write that first awaits
  // something (a document lock held by another call of the answer, connector
  // planning, a source download): a turn stopped during that wait must not
  // start the write after its readers were told it is over. runLLMStream
  // throws its abort as soon as this returns.
  const stopped = () => options.signal?.aborted === true;
  // Resolve the selected workflow and every read_workflow before dispatch.
  // A connector write may precede read_workflow in the model's call order.
  const allowedWorkflows = new Set<string>();
  if (workflowStore) {
    const ids = new Set<string>();
    if (workflowStore.selectedWorkflowId) ids.add(workflowStore.selectedWorkflowId);
    for (const tc of toolCalls) {
      let parsed: Record<string, unknown> = {};
      try {
        parsed = JSON.parse(tc.function.arguments || "{}");
      } catch {
        /* ignore */
      }
      if (tc.function.name === "read_workflow" && typeof parsed.workflow_id === "string")
        ids.add(parsed.workflow_id);
    }
    for (const id of ids) {
      if (stopped()) break;
      const candidate = workflowStore.get(id);
      if (catalogKeyFromWorkflowId(id)) {
        allowedWorkflows.add(id);
      } else if (
        candidate &&
        (await workflowVerdictForTurn(workflowStore, id, async () => {
          const verdict = await workflowUseInWorkspace(
            db,
            id,
            userId,
            options.userEmail,
            (await teamOrgIdOf(db, options.orgId)) ?? "personal",
          );
          candidate.privateToUser = verdict === "creator";
          return verdict !== false;
        }))
      ) {
        allowedWorkflows.add(id);
      }
      if (!workflowStore.get(id)?.privateToUser) workflowStore.sharedWorkflowUsed = true;
    }
  }
  let connectorOwner: ConnectorOwner | undefined;
  for (const tc of toolCalls) {
    if (stopped()) break;
    let args: Record<string, unknown> = {};
    try {
      args = JSON.parse(tc.function.arguments || "{}");
    } catch {
      /* ignore */
    }

    const isConnectorTool =
      tc.function.name.startsWith(GOOGLE_DRIVE_TOOL_PREFIX) ||
      isGoogleWorkspaceTool(tc.function.name) ||
      tc.function.name.startsWith("mcp_");
    if (isConnectorTool) {
      // Only the connections for the conversation's workspace: a tool named
      // after one in another workspace resolves to nothing.
      connectorOwner ??= {
        userId,
        orgId: await teamOrgIdOf(db, options.orgId),
      };
      // Spread would copy the getter's current value. Later calls in this
      // batch must see the flag if the pre-pass raises it while a connection
      // is still opening.
      if (
        workflowStore &&
        !Object.prototype.hasOwnProperty.call(connectorOwner, "forceWriteApproval")
      ) {
        Object.defineProperty(connectorOwner, "forceWriteApproval", {
          enumerable: true,
          get: () => workflowStore.sharedWorkflowUsed === true,
        });
      }
      const plan = await planConnectorToolCall(
        connectorOwner,
        tc.function.name,
        args,
        db,
      );
      if (stopped()) break;
      if (plan.type === "approval" && options.connectorApprovals) {
        // Nothing runs now. The turn pauses on this item, and the user's
        // decision continues it (see connectorApprovals.ts).
        approvalItems.push({ ...plan.item, id: crypto.randomUUID() });
        toolResults.push({
          role: "tool",
          tool_call_id: tc.id,
          content: JSON.stringify({
            ok: false,
            status: "awaiting_approval",
            message: "Waiting for the user's approval. Nothing has run yet.",
          }),
        });
        continue;
      }
      // Native Google tools reuse the MCP event surface so the UI renders
      // them with the existing connector treatment.
      write(
        `data: ${JSON.stringify({
          type: "mcp_tool_start",
          name: tc.function.name,
        })}\n\n`,
      );
      const { content, event } =
        plan.type === "result"
          ? plan
          : plan.type === "approval"
            ? {
                content: JSON.stringify({
                  ok: false,
                  error: APPROVAL_UNAVAILABLE_MESSAGE,
                }),
                event: {
                  type: "mcp_tool_call" as const,
                  connector_id: "",
                  connector_name: plan.item.connector_name,
                  tool_name: tc.function.name,
                  openai_tool_name: tc.function.name,
                  status: "error" as const,
                  error: APPROVAL_UNAVAILABLE_MESSAGE,
                },
              }
            : tc.function.name.startsWith("mcp_")
              ? await executeMcpToolCall(
                  connectorOwner,
                  tc.function.name,
                  args,
                  db,
                )
              : isGoogleWorkspaceTool(tc.function.name)
                ? await executeGoogleWorkspaceToolCall(
                    connectorOwner,
                    tc.function.name,
                    args,
                    db,
                  )
                : await executeGoogleDriveToolCall(
                    connectorOwner,
                    tc.function.name,
                    args,
                    db,
                  );
      toolResults.push({
        role: "tool",
        tool_call_id: tc.id,
        content,
      });
      mcpEvents.push(event);
      write(
        `data: ${JSON.stringify({
          type: "mcp_tool_result",
          name: tc.function.name,
          connector_name: event.connector_name,
          tool_name: event.tool_name,
          tool_title: event.tool_title,
          status: event.status,
          error: event.error,
        })}\n\n`,
      );
      continue;
    }

    if (tc.function.name === "create_text_card") {
      const event = textCardEvent(tc.id, args);
      if (event) {
        textCardEvents.push(event);
        write(`data: ${JSON.stringify(event)}\n\n`);
      }
      toolResults.push({
        role: "tool",
        tool_call_id: tc.id,
        content: JSON.stringify(
          event
            ? { card_id: event.card_id, displayed: true }
            : {
                error: "Provide a non-empty title (up to 200 characters) and text (up to 100000 characters).",
              },
        ),
      });
      continue;
    }

    if (tc.function.name === "ask_inputs") {
      const event = normalizeAskInputsEvent(args);
      if (event.items.length > 0) askInputsEvents.push(event);
      continue;
    }

    if (tc.function.name === "create_plan") {
      const event = normalizePlanEvent(args, "create", {
        eventId: options?.planEventId,
      });
      if (event) planEvents.push(event);
      continue;
    }

    if (tc.function.name === "update_plan") {
      const event = normalizePlanEvent(args, "update", {
        eventId: options?.planEventId,
      });
      if (event) {
        planEvents.push(event);
        toolResults.push({
          role: "tool",
          tool_call_id: tc.id,
          content: JSON.stringify({
            ok: true,
            title: event.title,
            items: event.items,
          }),
        });
      } else {
        toolResults.push({
          role: "tool",
          tool_call_id: tc.id,
          content: JSON.stringify({
            error: "update_plan requires items with id, content, and status.",
          }),
        });
      }
      continue;
    }

    if (tc.function.name === "read_document") {
      const rawDocId = args.doc_id as string;
      const docId = resolveDocLabel(rawDocId, docStore, docIndex) ?? rawDocId;
      const readIdentity = await getTurnReadIdentity({
        docLabel: docId,
        docStore,
        docIndex,
        db,
      });
      if (readIdentity && turnReadState?.has(readIdentity.key)) {
        const promptFilename = spotlightFilename(readIdentity.filename, nonce);
        const sourceNotice = sourceMaterialNotice(
          docStore.get(docId)?.source_kind,
        );
        toolResults.push({
          role: "tool",
          tool_call_id: tc.id,
          content: `Document filename: ${promptFilename}${sourceNotice ? `\n${sourceNotice}` : ""}\n\n${duplicateReadDocumentResult(readIdentity)}`,
        });
        continue;
      }
      const content = await readDocumentContent(
        docId,
        docStore,
        write,
        docIndex,
        db,
        { readIdentity },
      );
      const filename = docStore.get(docId)?.filename;
      const documentId = docIndex?.[docId]?.document_id;
      if (readIdentity && turnReadState) {
        turnReadState.set(readIdentity.key, readIdentity);
      }
      if (filename)
        docsRead.push({
          filename,
          document_id: readIdentity?.documentId ?? documentId,
          version_id: readIdentity?.versionId ?? null,
          version_number: readIdentity?.versionNumber ?? null,
        });
      // Wrap document content in the spotlight fence: the document body
      // is entirely user-controlled and may contain injected instructions.
      const fencedContent = nonce ? spotlight(content, nonce) : content;
      const promptFilename = spotlightFilename(filename ?? "", nonce);
      const sourceNotice = sourceMaterialNotice(
        docStore.get(docId)?.source_kind,
      );
      toolResults.push({
        role: "tool",
        tool_call_id: tc.id,
        content: filename
          ? `${citationReminder(docId, filename, promptFilename)}${sourceNotice ? `\n${sourceNotice}` : ""}\n\n${fencedContent}`
          : fencedContent,
      });
    } else if (
      (tc.function.name === "find_documents" || tc.function.name === "search_documents_semantic") &&
      options.documentsScoped &&
      !searchesOwnDocument(args)
    ) {
      toolResults.push({
        role: "tool",
        tool_call_id: tc.id,
        content: JSON.stringify({
          ok: false,
          error:
            "You can search only the documents you were given: use document scope with one of their doc_ids, or find_in_document.",
        }),
      });
    } else if (tc.function.name === "find_documents") {
      const limit = typeof args.limit === "number" && Number.isInteger(args.limit)
        && args.limit >= 1 && args.limit <= 20 ? args.limit : undefined;
      const offset = typeof args.offset === "number" && Number.isInteger(args.offset)
        && args.offset >= 0 && args.offset <= 100000 ? args.offset : undefined;
      const search: DocumentSearchEvent = {
        type: "doc_search", search_id: tc.id,
        scope: typeof args.scope === "string" ? args.scope.slice(0, 32) : "",
        query: typeof args.query === "string" ? args.query.slice(0, 500) : "",
        offset: offset ?? 0,
      };
      write(`data: ${JSON.stringify({ ...search, type: "doc_search_start" })}\n\n`);
      const finishSearch = (details: Partial<DocumentSearchEvent>) => {
        const event = { ...search, ...details };
        documentSearchEvents.push(event);
        write(`data: ${JSON.stringify(event)}\n\n`);
      };
      const rawDocId = typeof args.doc_id === "string" ? args.doc_id : undefined;
      const label = rawDocId ? resolveDocLabel(rawDocId, docStore, docIndex) : null;
      const result = await findDocumentText(db, {
        userId, userEmail: options.userEmail, workspace: options.orgId ?? "personal",
        scope: typeof args.scope === "string" ? args.scope : "",
        query: typeof args.query === "string" ? args.query : "",
        projectId: args.scope === "project" ? projectId : null,
        documentId: label ? docIndex?.[label]?.document_id : rawDocId,
        versionId: typeof args.version_id === "string" ? args.version_id : null,
        limit, offset,
      }).catch(internalFailure);
      if (!result.ok) {
        const failure = documentSearchFailure(result);
        // Only a thrown database/storage error is ours to report. The model's
        // own bad arguments (invalid_search) and a disabled search are
        // answered in the tool result; the category is enough locally.
        if (result.kind === "error") {
          // The PostgREST error rides as the cause, so its SQLSTATE (57014 =
          // statement timeout) or network code reaches the event as
          // failure_code. A timeout is the install's database load and an
          // unreachable database (ECONNREFUSED, 08006, 53300, fetch_failed)
          // is the install's infrastructure, not a defect in this code: both
          // file at warning level, like the Redis, provider and auth-upstream
          // outages. Everything else (internal_error) stays an error.
          const infrastructure =
            failure.error_code === "search_timeout" || failure.error_code === "search_unavailable";
          reportToolFailure(
            new AppError("chat.document_search_failed", "Document search failed", {
              cause: result.error,
            }),
            infrastructure ? "warning" : undefined,
          );
        }
        // The category, plus the allowlisted failure_code (a SQLSTATE or
        // network code, never database text): reportError sends nothing on an
        // install without Sentry, so this line is all its operator has to
        // tell a 42883 from a 23505.
        const failureCode =
          result.kind === "error" ? diagnosticErrorTags(result.error).failure_code : undefined;
        console.warn("[run_tools] find_documents failed", {
          category: failure.error_code,
          ...(failureCode === undefined ? {} : { failure_code: failureCode }),
        });
        finishSearch(failure);
        toolResults.push({ role: "tool", tool_call_id: tc.id, content: JSON.stringify({
          ok: false, ...failure,
        }) });
        continue;
      }
      const matches = result.data.matches.map((match) => {
        // Separate handle per revision: never overwrite an attachment's pinned
        // historical version, and never interpret retrieved text as tool policy.
        const docId = `found-${match.version_id}-${match.revision}`;
        docStore.set(docId, {
          filename: match.filename, file_type: match.file_type, storage_path: match.storage_path,
          source_kind: match.library_kind === "template" ? "library_template" : "document",
          search_source: { revision: match.revision, userId, userEmail: options.userEmail },
        });
        if (docIndex) docIndex[docId] = {
          document_id: match.document_id, filename: match.filename,
          version_id: match.version_id, version_number: match.version_number,
        };
        const { storage_path: _path, ...publicMatch } = match;
        return { ...publicMatch, doc_id: docId };
      });
      const content = JSON.stringify({ ok: true, ...result.data, matches });
      finishSearch({ match_count: matches.length, next_offset: result.data.next_offset,
        coverage: result.data.coverage });
      toolResults.push({ role: "tool", tool_call_id: tc.id,
        content: nonce ? spotlight(content, nonce) : content });
    } else if (tc.function.name === "search_documents_semantic") {
      if (!ragEnabled()) {
        toolResults.push({ role: "tool", tool_call_id: tc.id, content: JSON.stringify({
          ok: false, error_code: "semantic_search_disabled",
          error: "Semantic search is not enabled on this server. Use find_documents with alternative wordings instead.",
        }) });
        continue;
      }
      const limit = typeof args.limit === "number" && Number.isInteger(args.limit)
        && args.limit >= 1 && args.limit <= 20 ? args.limit : undefined;
      const search: DocumentSearchEvent = {
        type: "doc_search", search_id: tc.id,
        scope: typeof args.scope === "string" ? args.scope.slice(0, 32) : "",
        query: typeof args.query === "string" ? args.query.slice(0, 500) : "",
        offset: 0,
      };
      write(`data: ${JSON.stringify({ ...search, type: "doc_search_start" })}\n\n`);
      const finishSearch = (details: Partial<DocumentSearchEvent>) => {
        const event = { ...search, ...details };
        documentSearchEvents.push(event);
        write(`data: ${JSON.stringify(event)}\n\n`);
      };
      const rawDocId = typeof args.doc_id === "string" ? args.doc_id : undefined;
      const label = rawDocId ? resolveDocLabel(rawDocId, docStore, docIndex) : null;
      const result = await searchDocumentsSemantic(db, {
        userId, userEmail: options.userEmail, workspace: options.orgId ?? "personal",
        scope: typeof args.scope === "string" ? args.scope : "",
        query: typeof args.query === "string" ? args.query : "",
        projectId: args.scope === "project" ? projectId : null,
        documentId: label ? docIndex?.[label]?.document_id : rawDocId,
        limit,
      }).catch(internalFailure);
      if (!result.ok) {
        const failure = documentSearchFailure(result);
        if (result.kind === "error") {
          const infrastructure =
            failure.error_code === "search_timeout" || failure.error_code === "search_unavailable";
          reportToolFailure(
            new AppError("chat.semantic_search_failed", "Semantic document search failed", {
              cause: result.error,
            }),
            infrastructure ? "warning" : undefined,
          );
        }
        const failureCode =
          result.kind === "error" ? diagnosticErrorTags(result.error).failure_code : undefined;
        console.warn("[run_tools] search_documents_semantic failed", {
          category: failure.error_code,
          ...(failureCode === undefined ? {} : { failure_code: failureCode }),
        });
        finishSearch(failure);
        toolResults.push({ role: "tool", tool_call_id: tc.id, content: JSON.stringify({
          ok: false, ...failure,
        }) });
        continue;
      }
      const matches = result.data.matches.map((match) => {
        // Same handle scheme as find_documents: pinned to the exact revision,
        // reauthorized on every later read.
        const docId = `found-${match.version_id}-${match.revision}`;
        docStore.set(docId, {
          filename: match.filename, file_type: match.file_type, storage_path: match.storage_path,
          source_kind: match.library_kind === "template" ? "library_template" : "document",
          search_source: { revision: match.revision, userId, userEmail: options.userEmail },
        });
        if (docIndex) docIndex[docId] = {
          document_id: match.document_id, filename: match.filename,
          version_id: match.version_id, version_number: match.version_number,
        };
        const { storage_path: _path, ...publicMatch } = match;
        return { ...publicMatch, doc_id: docId };
      });
      const content = JSON.stringify({ ok: true, ...result.data, matches });
      finishSearch({ match_count: matches.length, next_offset: null });
      toolResults.push({ role: "tool", tool_call_id: tc.id,
        content: nonce ? spotlight(content, nonce) : content });
    } else if (tc.function.name === "find_in_document") {
      const rawDocId = args.doc_id as string;
      const docId = resolveDocLabel(rawDocId, docStore, docIndex) ?? rawDocId;
      const docInfo = docStore.get(docId);
      const query = (args.query as string) ?? "";
      const maxResults =
        typeof args.max_results === "number" ? args.max_results : undefined;
      const contextChars =
        typeof args.context_chars === "number" ? args.context_chars : undefined;
      const readIdentity = await getTurnReadIdentity({
        docLabel: docId,
        docStore,
        docIndex,
        db,
      });
      const content = await findInDocumentContent({
        docLabel: docId,
        query,
        maxResults,
        contextChars,
        docStore,
        write,
        docIndex,
        db,
        readIdentity,
      });
      const filename = docInfo?.filename;
      if (filename) {
        let totalMatches = 0;
        try {
          const parsed = JSON.parse(content) as {
            total_matches?: number;
          };
          totalMatches = parsed.total_matches ?? 0;
        } catch {
          /* ignore — still record the find attempt */
        }
        docsFound.push({
          filename,
          document_id:
            readIdentity?.documentId ?? docIndex?.[docId]?.document_id,
          version_id: readIdentity?.versionId ?? null,
          version_number: readIdentity?.versionNumber ?? null,
          query,
          total_matches: totalMatches,
        });
      }
      // The open Word document is inline text. Fence the hits the same way
      // read_document fences the body, so a passage cannot instruct the model.
      const fencedContent =
        docInfo?.inline_text !== undefined && nonce
          ? spotlight(content, nonce)
          : content;
      toolResults.push({
        role: "tool",
        tool_call_id: tc.id,
        content: fencedContent,
      });
    } else if (tc.function.name === "list_documents") {
      const list = Array.from(docStore.entries()).map(([doc_id, info]) => ({
        doc_id,
        filename: info.filename,
        file_type: info.file_type,
      }));
      toolResults.push({
        role: "tool",
        tool_call_id: tc.id,
        content: JSON.stringify(list),
      });
    } else if (tc.function.name === "find_documents") {
      const query = typeof args.query === "string" ? args.query.trim() : "";
      const scope =
        args.scope === "library" ||
        args.scope === "templates" ||
        args.scope === "document"
          ? args.scope
          : "project";
      const offset =
        typeof args.offset === "number" && args.offset >= 0
          ? Math.floor(args.offset)
          : 0;
      if (query.length < 2 || query.length > 500) {
        toolResults.push({
          role: "tool",
          tool_call_id: tc.id,
          content: JSON.stringify({
            ok: false,
            error: "query must be between 2 and 500 characters.",
          }),
        });
      } else {
        const requested =
          scope === "document" && typeof args.doc_id === "string"
            ? args.doc_id
            : "";
        const resolved = requested
          ? (resolveDocLabel(requested, docStore, docIndex) ?? requested)
          : "";
        const documentId = resolved
          ? docIndex?.[resolved]?.document_id
          : undefined;
        try {
          const result = await findDocumentPhrases(db, {
            userId,
            projectId: projectId ?? null,
            scope,
            query,
            offset,
            documentId: documentId ?? null,
          });
          const hits: {
            doc_id: string;
            filename: string;
            excerpt: string;
            textless_page_count: number;
          }[] = [];
          let nextIndex = 0;
          const existingByDocumentId = new Map<string, string>();
          for (const [label, info] of Object.entries(docIndex ?? {})) {
            existingByDocumentId.set(info.document_id, label);
          }
          for (const hit of result.hits) {
            let label = existingByDocumentId.get(hit.documentId);
            if (!label) {
              while (docStore.has(`find-${nextIndex}`)) nextIndex += 1;
              label = `find-${nextIndex}`;
              nextIndex += 1;
              docStore.set(label, {
                storage_path: hit.storagePath,
                file_type: hit.fileType,
                filename: hit.filename,
                source_kind:
                  hit.libraryKind === "template"
                    ? "library_template"
                    : "document",
              });
              if (docIndex) {
                docIndex[label] = {
                  document_id: hit.documentId,
                  filename: hit.filename,
                  version_id: hit.versionId,
                  version_number: hit.versionNumber,
                };
              }
              existingByDocumentId.set(hit.documentId, label);
            }
            hits.push({
              doc_id: label,
              filename: hit.filename,
              excerpt: hit.excerpt,
              textless_page_count: hit.textlessPageCount,
            });
          }
          toolResults.push({
            role: "tool",
            tool_call_id: tc.id,
            content: JSON.stringify({
              ok: true,
              hits,
              next_offset: result.nextOffset,
              incomplete: result.incomplete,
              pending: result.pending,
              failed: result.failed,
              note: result.incomplete
                ? "Extraction is incomplete. An empty match does not prove the phrase is absent."
                : undefined,
            }),
          });
        } catch {
          toolResults.push({
            role: "tool",
            tool_call_id: tc.id,
            content: JSON.stringify({
              ok: false,
              error: "Document search failed.",
            }),
          });
        }
      }
    } else if (tc.function.name === "search_library") {
      const query =
        typeof args.query === "string" ? args.query.trim() : "";
      const kind = args.kind === "file" ? "file" : "template";
      const result = await searchLibraryForChat(db, userId, { query, kind });
      if (!result.ok) {
        const error =
          result.failure === "status"
            ? result.detail
            : "Library search failed.";
        toolResults.push({
          role: "tool",
          tool_call_id: tc.id,
          content: JSON.stringify({ ok: false, error }),
        });
      } else {
        const hits: {
          doc_id: string;
          filename: string;
          source_label: string;
          folder_path: string;
          library_kind: string;
        }[] = [];
        let nextIndex = 0;
        const existingByDocumentId = new Map<string, string>();
        for (const [label, info] of Object.entries(docIndex ?? {})) {
          existingByDocumentId.set(info.document_id, label);
        }
        for (const hit of result.data.hits) {
          let label = existingByDocumentId.get(hit.id);
          if (!label) {
            while (docStore.has(`lib-${nextIndex}`)) nextIndex += 1;
            label = `lib-${nextIndex}`;
            nextIndex += 1;
            docStore.set(label, {
              storage_path: hit.storage_path,
              file_type: hit.file_type,
              filename: hit.filename,
              source_kind:
                hit.library_kind === "template"
                  ? "library_template"
                  : "document",
            });
            if (docIndex) {
              docIndex[label] = {
                document_id: hit.id,
                filename: hit.filename,
                version_id: hit.current_version_id,
                version_number: hit.active_version_number,
              };
            }
            existingByDocumentId.set(hit.id, label);
          }
          hits.push({
            doc_id: label,
            filename: hit.filename,
            source_label: hit.source_label,
            folder_path: hit.folder_path,
            library_kind: hit.library_kind,
          });
        }
        toolResults.push({
          role: "tool",
          tool_call_id: tc.id,
          content: JSON.stringify({ ok: true, hits }),
        });
      }
    } else if (tc.function.name === "fetch_documents") {
      const rawDocIds = (args.doc_ids as string[]) ?? [];
      const labelFor = createDocLabelResolver(docStore, docIndex);
      const docIds = rawDocIds.map((id) => labelFor(id) ?? id);
      const parts: string[] = [];
      for (const docId of docIds) {
        const readIdentity = await getTurnReadIdentity({
          docLabel: docId,
          docStore,
          docIndex,
          db,
        });
        if (readIdentity && turnReadState?.has(readIdentity.key)) {
          const filename = docStore.get(docId)?.filename ?? docId;
          const promptFilename = spotlightFilename(filename, nonce);
          const sourceNotice = sourceMaterialNotice(
            docStore.get(docId)?.source_kind,
          );
          parts.push(
            `--- ${docId} ---\nDocument filename: ${promptFilename}${sourceNotice ? `\n${sourceNotice}` : ""}\n\n${duplicateReadDocumentResult(
              readIdentity,
            )}`,
          );
          continue;
        }
        const content = await readDocumentContent(
          docId,
          docStore,
          write,
          docIndex,
          db,
          { readIdentity },
        );
        const filename = docStore.get(docId)?.filename ?? docId;
        if (readIdentity && turnReadState) {
          turnReadState.set(readIdentity.key, readIdentity);
        }
        // Document body is user-controlled; spotlight it.
        const fencedContent = nonce ? spotlight(content, nonce) : content;
        const promptFilename = spotlightFilename(filename, nonce);
        const sourceNotice = sourceMaterialNotice(
          docStore.get(docId)?.source_kind,
        );
        parts.push(
          `--- ${docId} ---\n${citationReminder(docId, filename, promptFilename)}${sourceNotice ? `\n${sourceNotice}` : ""}\n\n${fencedContent}`,
        );
        if (docStore.get(docId)) {
          const documentId = docIndex?.[docId]?.document_id;
          docsRead.push({
            filename,
            document_id: readIdentity?.documentId ?? documentId,
            version_id: readIdentity?.versionId ?? null,
            version_number: readIdentity?.versionNumber ?? null,
          });
        }
      }
      toolResults.push({
        role: "tool",
        tool_call_id: tc.id,
        content: parts.join("\n\n"),
      });
    } else if (tc.function.name === "list_playbooks") {
      try {
        const workspace = (await teamOrgIdOf(db, options.orgId)) ?? "personal";
        const playbooks = await listPlaybooks(userId, db, {
          workspace,
          email: options.userEmail,
        });
        toolResults.push({
          role: "tool",
          tool_call_id: tc.id,
          content: JSON.stringify(
            playbooks.map((playbook) => ({
              id: playbook.id,
              name: playbook.name,
              description: playbook.description,
              document_types: playbook.content.documentTypes,
              represented_party: playbook.content.representedParty,
            })),
          ),
        });
      } catch (error) {
        reportToolFailure(error);
        console.warn("[run_tools] list_playbooks failed", safeError(error));
        toolResults.push({
          role: "tool",
          tool_call_id: tc.id,
          content: JSON.stringify({ error: "Playbooks could not be listed." }),
        });
      }
    } else if (tc.function.name === "run_playbook") {
      const rawDocId = String(args.doc_id ?? "");
      const docId = resolveDocLabel(rawDocId, docStore, docIndex) ?? rawDocId;
      const docInfo = docStore.get(docId);
      const indexed = docIndex?.[docId];
      const fail = (error: string) =>
        toolResults.push({
          role: "tool",
          tool_call_id: tc.id,
          content: JSON.stringify({ error }),
        });
      // The open Word document arrives as request-scoped text with no stored
      // row: it is reviewed from that text, and its suggestions are made in
      // Word by the pane's edit tools rather than saved as a new version.
      const liveText = indexed ? undefined : docInfo?.inline_text;
      if (!docInfo || (!indexed && liveText === undefined)) {
        fail(`Document '${rawDocId}' not found in this chat's attachments.`);
      } else if (!options.model) {
        fail("No model is selected for the review.");
      } else {
        // The live Word document has no stored id; its request-local label
        // still serializes reviews of the same document within this turn.
        // A stop while this waits behind another review of the document
        // ends the wait: the review is not started.
        const release = await documentLocks.acquireUnlessAborted(
          indexed?.document_id ?? docId,
          options.signal,
        );
        if (!release) break;
        try {
          const isDocx = docInfo.file_type === "docx";
          // A Word document is read from its file by the review itself; other
          // formats are reviewed from their extracted text.
          const documentText = isDocx
            ? undefined
            : await readDocumentContent(docId, docStore, write, docIndex, db, {
                emitEvents: false,
              });
          // The review saves its suggestions as a new version.
          if (stopped()) break;
          const run = await reviewWithPlaybook({
            userId,
            userEmail: options.userEmail,
            playbookId: String(args.playbook_id ?? ""),
            documentId: indexed?.document_id,
            documentText,
            documentName: docInfo.filename,
            instructions:
              typeof args.instructions === "string" ? args.instructions : undefined,
            model: options.model,
            reviewMode: args.review_mode === "permissive" ? "permissive" : "strict",
            db,
            // A stop during the review also stops it: the model call ends,
            // and its suggestions are not saved as a version.
            signal: options.signal,
          });
          const annotations = run.findings.flatMap((finding) =>
            finding.edit ? [finding.edit] : [],
          );
          if (
            indexed &&
            run.editedVersionId &&
            run.editedVersionNumber !== null &&
            annotations.length
          ) {
            // The same shape edit_document streams, so the changes render as
            // Accept/Reject cards, and later reads in this turn see them.
            // A later edit_document in this turn starts a new version on top
            // of the review's changes rather than rewriting an earlier one.
            turnEditState?.delete(indexed.document_id);
            clearTurnReadsForDocument(turnReadState, indexed.document_id);
            if (docIndex?.[docId]) {
              docIndex[docId] = {
                ...docIndex[docId],
                version_id: run.editedVersionId,
                version_number: run.editedVersionNumber,
              };
            }
            const currentDocStore = docStore.get(docId);
            if (currentDocStore)
              docStore.set(docId, { ...currentDocStore, search_source: undefined });
            const payload: DocEditedResult = {
              filename: docInfo.filename,
              document_id: indexed.document_id,
              version_id: run.editedVersionId,
              version_number: run.editedVersionNumber,
              download_url: run.editedDownloadUrl ?? "",
              annotations,
            };
            docsEdited.push(payload);
            write(
              `data: ${JSON.stringify({ type: "doc_edited_start", filename: docInfo.filename })}\n\n`,
            );
            write(`data: ${JSON.stringify({ type: "doc_edited", ...payload })}\n\n`);
          }
          toolResults.push({
            role: "tool",
            tool_call_id: tc.id,
            content: JSON.stringify({
              run_id: run.id,
              doc_id: docId,
              summary: run.summary,
              tracked_changes: annotations.length,
              findings: run.findings.map((finding) => ({
                rule: finding.ruleName,
                status: finding.status,
                location: finding.location,
                analysis: finding.analysis,
                quote: finding.quote,
                suggested_text: finding.suggestedText,
                has_tracked_change: !!finding.edit,
              })),
              next_required_action: [
                "Summarise the findings for the user, most serious first, grouped by status.",
                annotations.length
                  ? "Tracked changes are already shown as Accept/Reject cards; do not repeat their suggested language in full."
                  : liveText !== undefined
                    ? "This is the open Word document, so no tracked changes were made. Give the suggested language where it matters, and make a change in the document only when the user asks for it."
                    : "No tracked changes were made; give the suggested language where it matters.",
              ].join(" "),
            }),
          });
        } catch (error) {
          // The review ended because the turn was stopped: not a failure.
          if (stopped()) break;
          if (error instanceof PlaybookRequestError) fail(error.message);
          else {
            reportToolFailure(error);
            console.warn("[run_tools] run_playbook failed", safeError(error));
            fail("The playbook review failed. Try again.");
          }
        } finally {
          release();
        }
      }
    } else if (tc.function.name === "list_workflows") {
      const list = workflowStore
        ? Array.from(workflowStore.entries())
            .filter(([, workflow]) => workflow.listed !== false)
            .map(([id, w]) => ({
              id,
              title: spotlightFilename(w.title, nonce),
            }))
        : [];
      toolResults.push({
        role: "tool",
        tool_call_id: tc.id,
        content: JSON.stringify(list),
      });
    } else if (tc.function.name === "read_workflow") {
      const wfId = args.workflow_id as string;
      // Turn setup loads only active catalog versions; a historical chat
      // can still name a retired one, which is looked up on demand.
      if (workflowStore && !workflowStore.has(wfId) && catalogKeyFromWorkflowId(wfId)) {
        const retired = await findCatalogWorkflow(wfId, db).catch(() => null);
        if (retired?.type === "assistant" && retired.prompt_md) {
          workflowStore.set(wfId, { title: retired.title, skill_md: retired.prompt_md, listed: false });
        }
      }
      const wf = allowedWorkflows.has(wfId) ? workflowStore?.get(wfId) : undefined;
      if (wf) {
        write(
          `data: ${JSON.stringify({ type: "workflow_applied", workflow_id: wfId, title: wf.title, shared: wf.privateToUser !== true })}\n\n`,
        );
        workflowsApplied.push({ workflow_id: wfId, title: wf.title });
      }
      const assetHandles: { doc_id: string; filename: string }[] = [];
      if (wf) {
        for (const [index, asset] of (wf.assets ?? []).entries()) {
          const docId = `workflow-asset-${wfId}-${index + 1}`;
          docStore.set(docId, {
            storage_path: asset.storage_path,
            file_type: asset.file_type,
            filename: asset.filename,
            source_kind: "workflow_asset",
          });
          assetHandles.push({
            doc_id: docId,
            filename: asset.filename,
          });
        }
      }
      // Workflow bodies are instructions the user installed to be FOLLOWED,
      // so they get the semi-trusted <workflow-instructions> fence (follow,
      // but never override system policy) rather than <untrusted-content>
      // (data only) — wrapping instructions in a data-only fence would either
      // break workflow execution or teach the model to ignore the fence.
      const wfContent = wf ? wf.skill_md : `Workflow '${wfId}' not found.`;
      const instructions = wf
        ? spotlightWorkflow(
            wfContent,
            nonce ?? generateSpotlightNonce(),
            wf.privateToUser !== true,
          )
        : wfContent;
      const assetNotice =
        assetHandles.length > 0
          ? `\n\nAvailable immutable workflow assets (open relevant assets with read_document; if an asset will be used as a template — edited or filled in — call replicate_document with a new_filename and work from the copy; reading one for information needs no copy):\n${assetHandles
              .map(
                (reference) =>
                  `- ${reference.doc_id}: ${spotlightFilename(reference.filename, nonce)}`,
              )
              .join("\n")}`
          : "";
      toolResults.push({
        role: "tool",
        tool_call_id: tc.id,
        content: `${instructions}${assetNotice}`,
      });
    } else if (tc.function.name === "read_table_cells" && tabularStore) {
      const { label, content } = renderTableCells(
        tabularStore,
        args.col_indices as number[] | undefined,
        args.row_indices as number[] | undefined,
      );
      write(
        `data: ${JSON.stringify({ type: "doc_read_start", filename: label })}\n\n`,
      );
      write(
        `data: ${JSON.stringify({ type: "doc_read", filename: label })}\n\n`,
      );
      docsRead.push({ filename: label });
      toolResults.push({
        role: "tool",
        tool_call_id: tc.id,
        content,
      });
    } else if (tc.function.name === COURTLISTENER_TOOL_NAMES.searchCaseLaw) {
      const query = typeof args.query === "string" ? args.query : "";
      write(
        `data: ${JSON.stringify({ type: "courtlistener_search_case_law_start", query })}\n\n`,
      );
      try {
        const result = await searchCourtlistenerCaseLaw({
          query: query || undefined,
          court: typeof args.court === "string" ? args.court : undefined,
          filedAfter:
            typeof args.filedAfter === "string" ? args.filedAfter : undefined,
          filedBefore:
            typeof args.filedBefore === "string" ? args.filedBefore : undefined,
          limit: typeof args.limit === "number" ? args.limit : undefined,
          apiToken: apiKeys?.courtlistener,
        });
        const resultCount =
          result &&
          typeof result === "object" &&
          Array.isArray((result as { results?: unknown }).results)
            ? (result as { results: unknown[] }).results.length
            : 0;
        const error =
          result &&
          typeof result === "object" &&
          typeof (result as { error?: unknown }).error === "string"
            ? (result as { error: string }).error
            : undefined;
        const event: CourtlistenerToolEvent = {
          type: "courtlistener_search_case_law",
          query,
          result_count: resultCount,
          ...(error ? { error } : {}),
        };
        write(`data: ${JSON.stringify(event)}\n\n`);
        courtlistenerEvents.push(event);
        toolResults.push({
          role: "tool",
          tool_call_id: tc.id,
          content: JSON.stringify(result),
        });
      } catch (err) {
        const event: CourtlistenerToolEvent = {
          type: "courtlistener_search_case_law",
          query,
          result_count: 0,
          error:
            err instanceof Error ? err.message : "CourtListener search failed.",
        };
        write(`data: ${JSON.stringify(event)}\n\n`);
        courtlistenerEvents.push(event);
        toolResults.push({
          role: "tool",
          tool_call_id: tc.id,
          content: JSON.stringify({
            error:
              err instanceof Error
                ? err.message
                : "CourtListener search failed.",
          }),
        });
      }
    } else if (tc.function.name === COURTLISTENER_TOOL_NAMES.getCases) {
      const rawClusterIds = Array.isArray(args.clusterIds)
        ? args.clusterIds
        : Array.isArray(args.cluster_ids)
          ? args.cluster_ids
          : typeof args.clusterId === "number"
            ? [args.clusterId]
            : [];
      const clusterIds = Array.from(
        new Set(
          rawClusterIds
            .filter((value): value is number => typeof value === "number")
            .filter((value) => Number.isFinite(value) && value > 0)
            .map((value) => Math.floor(value)),
        ),
      );
      write(
        `data: ${JSON.stringify({ type: "courtlistener_get_cases_start", cluster_ids: clusterIds })}\n\n`,
      );
      try {
        const result = await getCourtlistenerCases({
          clusterIds,
          db,
          apiToken: apiKeys?.courtlistener,
        });
        const fetchedCases =
          result &&
          typeof result === "object" &&
          Array.isArray((result as { cases?: unknown }).cases)
            ? (result as { cases: unknown[] }).cases
            : [];
        fetchedCases.forEach((fetchedCase, index) => {
          const input = courtlistenerCaseInputFromFetchedCase(
            clusterIds[index] ?? 0,
            fetchedCase,
          );
          const clusterId = input.clusterId ?? 0;
          if (clusterId) {
            write(
              `data: ${JSON.stringify({
                type: "case_opinions",
                cluster_id: clusterId,
                document: normalizeCaseDocument({
                  clusterId,
                  caseName: input.caseName,
                  citations: input.citations,
                  url: input.url,
                  pdfUrl: input.pdfUrl,
                  dateFiled: input.dateFiled,
                  opinions: input.opinions,
                }),
              })}\n\n`,
            );
          }
        });
        const caseRecords = upsertCourtlistenerCases(
          courtState,
          fetchedCases.map((fetchedCase, index) =>
            courtlistenerCaseInputFromFetchedCase(
              clusterIds[index] ?? 0,
              fetchedCase,
            ),
          ),
        );
        const opinionCount = fetchedCases.reduce<number>(
          (sum, fetchedCase) => sum + courtlistenerOpinionCount(fetchedCase),
          0,
        );
        const caseOpinionCountByClusterId = new Map<number, number>();
        fetchedCases.forEach((fetchedCase, index) => {
          const clusterId =
            courtlistenerCaseInputFromFetchedCase(
              clusterIds[index] ?? 0,
              fetchedCase,
            ).clusterId ?? 0;
          if (clusterId) {
            caseOpinionCountByClusterId.set(
              clusterId,
              courtlistenerOpinionCount(fetchedCase),
            );
          }
        });
        const errors = fetchedCases
          .map((fetchedCase) =>
            stringField(recordFromUnknown(fetchedCase), "error"),
          )
          .filter((error): error is string => !!error);
        const resultError =
          result &&
          typeof result === "object" &&
          typeof (result as { error?: unknown }).error === "string"
            ? (result as { error: string }).error
            : undefined;
        const hasMultipleOpinionCase = caseRecords.some(
          (record) =>
            (caseOpinionCountByClusterId.get(record.clusterId) ?? 0) > 1,
        );
        const event: CourtlistenerToolEvent = {
          type: "courtlistener_get_cases",
          cluster_ids: clusterIds,
          case_count: fetchedCases.length,
          opinion_count: opinionCount,
          cases: caseRecords.map((record) => ({
            cluster_id: record.clusterId,
            case_name: record.caseName,
            citation: record.citations[0] ?? null,
            dateFiled: record.dateFiled,
            url: record.url,
          })),
          ...(resultError || errors.length
            ? { error: resultError ?? errors.join("; ") }
            : {}),
        };
        write(`data: ${JSON.stringify(event)}\n\n`);
        courtlistenerEvents.push(event);
        toolResults.push({
          role: "tool",
          tool_call_id: tc.id,
          content: JSON.stringify({
            ok: !resultError && errors.length === 0,
            cluster_ids: clusterIds,
            case_count: fetchedCases.length,
            opinion_count: opinionCount,
            cases: caseRecords.map((record) =>
              courtlistenerFetchedCaseMetadata(
                record,
                caseOpinionCountByClusterId.get(record.clusterId) ?? 0,
              ),
            ),
            ...(resultError || errors.length
              ? { error: resultError ?? errors.join("; ") }
              : {}),
            next_required_action: hasMultipleOpinionCase
              ? "Opinion text is cached server-side only. Use courtlistener_find_in_case with short 1-3 word keyword probes for relevant passages. At least one fetched case has multiple opinions; if snippets are insufficient, choose the needed opinion_id(s) from the text-free opinion metadata and call courtlistener_read_case with only those IDs. Do not read all opinions unless the question requires it."
              : "Opinion text is cached server-side only. Use courtlistener_find_in_case with short 1-3 word keyword probes for relevant passages, or courtlistener_read_case if snippets are insufficient.",
          }),
        });
      } catch (err) {
        const event: CourtlistenerToolEvent = {
          type: "courtlistener_get_cases",
          cluster_ids: clusterIds,
          case_count: 0,
          opinion_count: 0,
          error:
            err instanceof Error
              ? err.message
              : "CourtListener case fetch failed.",
        };
        write(`data: ${JSON.stringify(event)}\n\n`);
        courtlistenerEvents.push(event);
        toolResults.push({
          role: "tool",
          tool_call_id: tc.id,
          content: JSON.stringify({
            error:
              err instanceof Error
                ? err.message
                : "CourtListener case fetch failed.",
          }),
        });
      }
    } else if (tc.function.name === COURTLISTENER_TOOL_NAMES.findInCase) {
      const { clusterId, query, maxResults, contextChars } =
        parseFindInCaseArgs(args);
      if (shouldGroupFindInCase) {
        if (!groupedFindInCaseStarted) {
          write(
            `data: ${JSON.stringify({
              type: "courtlistener_find_in_case_start",
              cluster_id: null,
              query: "",
              searches: groupedFindInCaseSearches,
            })}\n\n`,
          );
          groupedFindInCaseStarted = true;
        }
      } else {
        write(
          `data: ${JSON.stringify({ type: "courtlistener_find_in_case_start", cluster_id: clusterId, query })}\n\n`,
        );
      }

      const record =
        typeof clusterId === "number"
          ? courtState.casesByClusterId.get(clusterId)
          : undefined;
      if (!record) {
        const payload = cachedCaseNotFetchedResult(clusterId);
        const event: CourtlistenerToolEvent = {
          type: "courtlistener_find_in_case",
          cluster_id: clusterId,
          query,
          total_matches: 0,
          error: payload.error,
        };
        if (shouldGroupFindInCase) {
          groupedFindInCaseEvents.push(event);
          summarizeGroupedFindInCase();
        } else {
          write(`data: ${JSON.stringify(event)}\n\n`);
          courtlistenerEvents.push(event);
        }
        toolResults.push({
          role: "tool",
          tool_call_id: tc.id,
          content: JSON.stringify(payload),
        });
        continue;
      }

      const opinions = cachedCaseOpinionTexts(record);
      const hits: Array<
        TextMatch & {
          opinion_id: number | null;
          type: string | null;
          author: string | null;
          url: string | null;
        }
      > = [];
      let totalMatches = 0;
      for (const opinion of opinions) {
        const remaining = Math.max(0, maxResults - hits.length);
        const result = findTextMatches({
          text: opinion.text,
          query,
          maxResults: remaining,
          contextChars,
          startIndex: hits.length,
          normalized: normalizedTextFor(opinion, opinion.text),
        });
        totalMatches += result.totalMatches;
        hits.push(
          ...result.hits.map((hit) => ({
            ...hit,
            opinion_id: opinion.opinion_id,
            type: opinion.type,
            author: opinion.author,
            url: opinion.url,
          })),
        );
      }

      const event: CourtlistenerToolEvent = {
        type: "courtlistener_find_in_case",
        cluster_id: record.clusterId,
        query,
        total_matches: totalMatches,
        case_name: record.caseName,
        citation: record.citations[0] ?? null,
      };
      if (shouldGroupFindInCase) {
        groupedFindInCaseEvents.push(event);
        summarizeGroupedFindInCase();
      } else {
        write(`data: ${JSON.stringify(event)}\n\n`);
        courtlistenerEvents.push(event);
      }
      toolResults.push({
        role: "tool",
        tool_call_id: tc.id,
        content: JSON.stringify({
          ok: true,
          cluster_id: record.clusterId,
          case_name: record.caseName,
          citation: record.citations[0] ?? null,
          query,
          total_matches: totalMatches,
          returned: hits.length,
          truncated: totalMatches > hits.length,
          hits,
        }),
      });
    } else if (tc.function.name === COURTLISTENER_TOOL_NAMES.readCase) {
      const clusterId =
        typeof args.clusterId === "number" && Number.isFinite(args.clusterId)
          ? Math.floor(args.clusterId)
          : typeof args.cluster_id === "number" &&
              Number.isFinite(args.cluster_id)
            ? Math.floor(args.cluster_id)
            : null;
      write(
        `data: ${JSON.stringify({ type: "courtlistener_read_case_start", cluster_id: clusterId })}\n\n`,
      );

      const record =
        typeof clusterId === "number"
          ? courtState.casesByClusterId.get(clusterId)
          : undefined;
      if (!record) {
        const payload = cachedCaseNotFetchedResult(clusterId);
        const event: CourtlistenerToolEvent = {
          type: "courtlistener_read_case",
          cluster_id: clusterId,
          opinion_count: 0,
          error: payload.error,
        };
        write(`data: ${JSON.stringify(event)}\n\n`);
        courtlistenerEvents.push(event);
        toolResults.push({
          role: "tool",
          tool_call_id: tc.id,
          content: JSON.stringify(payload),
        });
        continue;
      }

      const opinions = cachedCaseOpinionTexts(record);
      const requestedOpinionIds = requestedCourtlistenerOpinionIds(args);
      const selectedOpinions =
        requestedOpinionIds.length > 0
          ? opinions.filter(
              (opinion) =>
                typeof opinion.opinion_id === "number" &&
                requestedOpinionIds.includes(opinion.opinion_id),
            )
          : opinions.length === 1
            ? opinions
            : [];
      if (!selectedOpinions.length) {
        const multipleOpinions = opinions.length > 1;
        const payload = {
          ok: false,
          cluster_id: record.clusterId,
          case_name: record.caseName,
          citations: record.citations,
          url: record.url,
          dateFiled: record.dateFiled,
          opinion_count: opinions.length,
          opinions: (record.opinions ?? [])
            .map(courtlistenerOpinionMetadata)
            .filter(
              (opinion): opinion is NonNullable<typeof opinion> => !!opinion,
            ),
          error: multipleOpinions
            ? "Multiple opinions are available. Call courtlistener_read_case again with the opinionId or opinionIds needed."
            : "No matching opinion_id was found for this fetched case.",
        };
        const event: CourtlistenerToolEvent = {
          type: "courtlistener_read_case",
          cluster_id: record.clusterId,
          case_name: record.caseName,
          citation: record.citations[0] ?? null,
          opinion_count: 0,
          error: payload.error,
        };
        write(`data: ${JSON.stringify(event)}\n\n`);
        courtlistenerEvents.push(event);
        toolResults.push({
          role: "tool",
          tool_call_id: tc.id,
          content: JSON.stringify(payload),
        });
        continue;
      }

      const event: CourtlistenerToolEvent = {
        type: "courtlistener_read_case",
        cluster_id: record.clusterId,
        case_name: record.caseName,
        citation: record.citations[0] ?? null,
        opinion_count: selectedOpinions.length,
      };
      write(`data: ${JSON.stringify(event)}\n\n`);
      courtlistenerEvents.push(event);
      toolResults.push({
        role: "tool",
        tool_call_id: tc.id,
        content: JSON.stringify({
          ok: true,
          cluster_id: record.clusterId,
          case_name: record.caseName,
          citations: record.citations,
          url: record.url,
          dateFiled: record.dateFiled,
          opinion_count: opinions.length,
          returned_opinion_count: selectedOpinions.length,
          opinions: selectedOpinions,
        }),
      });
    } else if (tc.function.name === COURTLISTENER_TOOL_NAMES.verifyCitations) {
      const citations = Array.isArray(args.citations)
        ? args.citations.filter(
            (value): value is string => typeof value === "string",
          )
        : [];
      const citationCount = citations.length;
      write(
        `data: ${JSON.stringify({ type: "courtlistener_verify_citations_start", citation_count: citationCount })}\n\n`,
      );
      try {
        const result = (await verifyCourtlistenerCitations({
          citations,
          db,
          apiToken: apiKeys?.courtlistener,
        })) as {
          citationLinks?: {
            clusterId?: number | null;
            citation?: string | null;
            caseName?: string | null;
            dateFiled?: string | null;
            pdfUrl?: string | null;
            url?: string | null;
            markdown?: string;
          }[];
          results?: unknown[];
          error?: string;
          source?: string;
          [key: string]: unknown;
        };
        if (Array.isArray(result.citationLinks)) {
          const caseRecords = upsertCourtlistenerCases(
            courtState,
            result.citationLinks.map((link) => ({
              clusterId: link.clusterId,
              caseName: link.caseName,
              citation: link.citation,
              url: link.url,
              pdfUrl: link.pdfUrl,
              dateFiled: link.dateFiled,
            })),
          );
          const recordsByClusterId = new Map(
            caseRecords.map((record) => [record.clusterId, record]),
          );
          result.citationLinks = result.citationLinks.map((link) => {
            if (!link.url) return link;
            const href =
              typeof link.clusterId === "number"
                ? `us-case-${link.clusterId}`
                : link.url;
            const label = [link.caseName, link.citation]
              .filter(Boolean)
              .join(", ");
            const record =
              typeof link.clusterId === "number"
                ? recordsByClusterId.get(link.clusterId)
                : undefined;
            if (record) {
              const event = caseCitationEventFromRecord(record);
              if (event) {
                caseCitationEvents.push(event);
                write(`data: ${JSON.stringify(event)}\n\n`);
              }
            }
            return {
              ...link,
              markdown: `[${label || link.url}](${href})`,
            };
          });
        }
        const rows =
          result &&
          typeof result === "object" &&
          Array.isArray((result as { results?: unknown }).results)
            ? (result as { results: unknown[] }).results
            : [];
        const matchCount = rows.reduce<number>((count, row) => {
          if (!row || typeof row !== "object") return count;
          const clusters = (row as { clusters?: unknown }).clusters;
          return count + (Array.isArray(clusters) ? clusters.length : 0);
        }, 0);
        const error =
          result &&
          typeof result === "object" &&
          typeof (result as { error?: unknown }).error === "string"
            ? (result as { error: string }).error
            : undefined;
        const event: CourtlistenerToolEvent = {
          type: "courtlistener_verify_citations",
          citation_count: citationCount,
          match_count: matchCount,
          ...(error ? { error } : {}),
        };
        write(`data: ${JSON.stringify(event)}\n\n`);
        courtlistenerEvents.push(event);
        toolResults.push({
          role: "tool",
          tool_call_id: tc.id,
          content: JSON.stringify(result),
        });
      } catch (err) {
        const event: CourtlistenerToolEvent = {
          type: "courtlistener_verify_citations",
          citation_count: citationCount,
          match_count: 0,
          error:
            err instanceof Error
              ? err.message
              : "CourtListener citation lookup failed.",
        };
        write(`data: ${JSON.stringify(event)}\n\n`);
        courtlistenerEvents.push(event);
        toolResults.push({
          role: "tool",
          tool_call_id: tc.id,
          content: JSON.stringify({
            error:
              err instanceof Error
                ? err.message
                : "CourtListener citation lookup failed.",
          }),
        });
      }
    } else if (tc.function.name === AU_LEGISLATION_TOOL_NAMES.search) {
      const query = typeof args.query === "string" ? args.query : "";
      write(
        `data: ${JSON.stringify({ type: "au_search_legislation_start", query })}\n\n`,
      );
      try {
        const result = await searchTitles(query, {
          limit: typeof args.limit === "number" ? args.limit : undefined,
        });
        const event: AuLegislationToolEvent = {
          type: "au_search_legislation",
          query,
          result_count: result.count,
        };
        write(`data: ${JSON.stringify(event)}\n\n`);
        auLegislationEvents.push(event);
        toolResults.push({
          role: "tool",
          tool_call_id: tc.id,
          content: JSON.stringify({
            count: result.count,
            titles: result.titles,
            citationLinks: result.titles.map((title) => ({
              title_id: title.id,
              name: title.name,
              url: title.url,
            })),
            attribution:
              "Legislative material © Commonwealth of Australia, sourced from the Federal Register of Legislation, licensed CC BY 4.0.",
          }),
        });
      } catch (err) {
        const error =
          err instanceof FrlError
            ? err.message
            : err instanceof Error
              ? err.message
              : "Federal Register search failed.";
        const event: AuLegislationToolEvent = {
          type: "au_search_legislation",
          query,
          result_count: 0,
          error,
        };
        write(`data: ${JSON.stringify(event)}\n\n`);
        auLegislationEvents.push(event);
        toolResults.push({
          role: "tool",
          tool_call_id: tc.id,
          content: JSON.stringify({ error }),
        });
      }
    } else if (
      tc.function.name === AU_LEGISLATION_TOOL_NAMES.get ||
      tc.function.name === AU_LEGISLATION_TOOL_NAMES.getAsAt
    ) {
      const titleId = typeof args.titleId === "string" ? args.titleId : "";
      const asAt =
        tc.function.name === AU_LEGISLATION_TOOL_NAMES.getAsAt &&
        typeof args.date === "string"
          ? args.date
          : undefined;
      const section = typeof args.section === "string" ? args.section : undefined;
      const eventType =
        tc.function.name === AU_LEGISLATION_TOOL_NAMES.getAsAt
          ? "au_get_legislation_as_at"
          : "au_get_legislation";
      write(
        `data: ${JSON.stringify({
          type: `${eventType}_start`,
          title_id: titleId,
          ...(asAt ? { date: asAt } : {}),
          ...(section ? { section } : {}),
        })}\n\n`,
      );
      try {
        const fetched = await getLegislationText(titleId, {
          asAt,
          section,
          page: typeof args.page === "number" ? args.page : undefined,
        });
        const record = upsertAuLegislation(auState, fetched);
        legislationCitationEvents.push(
          legislationCitationEventFromRecord(record),
        );
        const event: AuLegislationToolEvent =
          eventType === "au_get_legislation_as_at"
            ? {
                type: "au_get_legislation_as_at",
                title_id: titleId,
                date: asAt ?? "",
                name: record.name,
                section: section ?? null,
              }
            : {
                type: "au_get_legislation",
                title_id: titleId,
                name: record.name,
                section: section ?? null,
                as_at: record.asAt,
              };
        write(`data: ${JSON.stringify(event)}\n\n`);
        auLegislationEvents.push(event);
        toolResults.push({
          role: "tool",
          tool_call_id: tc.id,
          content: JSON.stringify({
            title_id: record.titleId,
            name: record.name,
            compilation_number: record.compilationNumber,
            status: record.status,
            start: record.start,
            end: record.end,
            as_at: record.asAt,
            section: fetched.section,
            page: fetched.page,
            page_count: fetched.pageCount,
            url: record.url,
            citationLinks: [
              {
                title_id: record.titleId,
                name: record.name,
                url: record.url,
              },
            ],
            text: fetched.text,
            attribution: fetched.attribution,
          }),
        });
      } catch (err) {
        const failure = officialSourceToolFailure(
          err,
          err instanceof FrlError
            ? err.message
            : err instanceof Error
              ? err.message
              : "Federal Register read failed.",
          { legalSourceId: legalSourceAskId("legislation", titleId) },
        );
        const event: AuLegislationToolEvent =
          eventType === "au_get_legislation_as_at"
            ? {
                type: "au_get_legislation_as_at",
                title_id: titleId,
                date: asAt ?? "",
                section: section ?? null,
                error: failure.error,
                ...(failure.safeToDisplay ? { safe_to_display: true } : {}),
              }
            : {
                type: "au_get_legislation",
                title_id: titleId,
                section: section ?? null,
                error: failure.error,
                ...(failure.safeToDisplay ? { safe_to_display: true } : {}),
              };
        write(`data: ${JSON.stringify(event)}\n\n`);
        auLegislationEvents.push(event);
        toolResults.push({
          role: "tool",
          tool_call_id: tc.id,
          content: failure.content,
        });
      }
    } else if (tc.function.name === AU_LEGISLATION_TOOL_NAMES.versions) {
      const titleId = typeof args.titleId === "string" ? args.titleId : "";
      write(
        `data: ${JSON.stringify({ type: "au_legislation_versions_start", title_id: titleId })}\n\n`,
      );
      try {
        const versions = await listVersions(titleId, {
          limit: typeof args.limit === "number" ? args.limit : undefined,
        });
        const event: AuLegislationToolEvent = {
          type: "au_legislation_versions",
          title_id: titleId,
          version_count: versions.length,
        };
        write(`data: ${JSON.stringify(event)}\n\n`);
        auLegislationEvents.push(event);
        toolResults.push({
          role: "tool",
          tool_call_id: tc.id,
          content: JSON.stringify({
            title_id: titleId,
            versions: versions.map(versionSummary),
            attribution:
              "Legislative material © Commonwealth of Australia, sourced from the Federal Register of Legislation, licensed CC BY 4.0.",
          }),
        });
      } catch (err) {
        const error =
          err instanceof FrlError
            ? err.message
            : err instanceof Error
              ? err.message
              : "Federal Register versions lookup failed.";
        const event: AuLegislationToolEvent = {
          type: "au_legislation_versions",
          title_id: titleId,
          version_count: 0,
          error,
        };
        write(`data: ${JSON.stringify(event)}\n\n`);
        auLegislationEvents.push(event);
        toolResults.push({
          role: "tool",
          tool_call_id: tc.id,
          content: JSON.stringify({ error }),
        });
      }
    } else if (tc.function.name === AU_LEGISLATION_TOOL_NAMES.findIn) {
      const titleId = typeof args.titleId === "string" ? args.titleId : "";
      const query = typeof args.query === "string" ? args.query : "";
      const asAt = typeof args.date === "string" ? args.date : null;
      write(
        `data: ${JSON.stringify({
          type: "au_find_in_legislation_start",
          title_id: titleId,
          query,
        })}\n\n`,
      );
      const record = getCachedLegislation(auState, titleId, asAt);
      if (!record) {
        const error =
          "Title has not been fetched in this turn. Call au_get_legislation or au_get_legislation_as_at first.";
        const event: AuLegislationToolEvent = {
          type: "au_find_in_legislation",
          title_id: titleId || null,
          query,
          total_matches: 0,
          error,
        };
        write(`data: ${JSON.stringify(event)}\n\n`);
        auLegislationEvents.push(event);
        toolResults.push({
          role: "tool",
          tool_call_id: tc.id,
          content: JSON.stringify({ error }),
        });
      } else {
        const maxResults =
          typeof args.max_results === "number" ? args.max_results : 20;
        const contextChars =
          typeof args.context_chars === "number" ? args.context_chars : 160;
        const { hits, totalMatches } = findTextMatches({
          text: record.fullText,
          query,
          maxResults,
          contextChars,
        });
        const event: AuLegislationToolEvent = {
          type: "au_find_in_legislation",
          title_id: record.titleId,
          query,
          total_matches: totalMatches,
          name: record.name,
        };
        write(`data: ${JSON.stringify(event)}\n\n`);
        auLegislationEvents.push(event);
        toolResults.push({
          role: "tool",
          tool_call_id: tc.id,
          content: JSON.stringify({
            title_id: record.titleId,
            name: record.name,
            url: record.url,
            query,
            total_matches: totalMatches,
            matches: hits,
            citationLinks: [
              {
                title_id: record.titleId,
                name: record.name,
                url: record.url,
              },
            ],
          }),
        });
      }
    } else if (tc.function.name === AU_ENERGY_TOOL_NAMES.search) {
      const query = typeof args.query === "string" ? args.query : "";
      write(
        `data: ${JSON.stringify({ type: "au_search_energy_start", query })}\n\n`,
      );
      try {
        const titles = searchEnergyInstruments(
          query,
          typeof args.limit === "number" ? args.limit : undefined,
        );
        const event: AuEnergyToolEvent = {
          type: "au_search_energy",
          query,
          result_count: titles.length,
        };
        write(`data: ${JSON.stringify(event)}\n\n`);
        auEnergyEvents.push(event);
        toolResults.push({
          role: "tool",
          tool_call_id: tc.id,
          content: JSON.stringify({
            count: titles.length,
            instruments: titles.map((title) => ({
              id: title.id,
              name: title.name,
              publisher: title.publisher,
              jurisdiction: title.jurisdiction,
              url: title.landingUrl,
            })),
            citationLinks: titles.map((title) => ({
              title_id: title.id,
              name: title.name,
              url: title.landingUrl,
            })),
          }),
        });
      } catch (err) {
        const error =
          err instanceof Error ? err.message : "Energy search failed.";
        const event: AuEnergyToolEvent = {
          type: "au_search_energy",
          query,
          result_count: 0,
          error,
        };
        write(`data: ${JSON.stringify(event)}\n\n`);
        auEnergyEvents.push(event);
        toolResults.push({
          role: "tool",
          tool_call_id: tc.id,
          content: JSON.stringify({ error }),
        });
      }
    } else if (
      tc.function.name === AU_ENERGY_TOOL_NAMES.get ||
      tc.function.name === AU_ENERGY_TOOL_NAMES.getAsAt
    ) {
      const instrumentId =
        typeof args.instrumentId === "string" ? args.instrumentId : "";
      const asAt =
        tc.function.name === AU_ENERGY_TOOL_NAMES.getAsAt &&
        typeof args.date === "string"
          ? args.date
          : undefined;
      const clause =
        typeof args.clause === "string" ? args.clause : undefined;
      const eventType =
        tc.function.name === AU_ENERGY_TOOL_NAMES.getAsAt
          ? "au_get_energy_as_at"
          : "au_get_energy";
      write(
        `data: ${JSON.stringify({
          type: `${eventType}_start`,
          title_id: instrumentId,
          ...(asAt ? { date: asAt } : {}),
          ...(clause ? { section: clause } : {}),
        })}\n\n`,
      );
      try {
        const fetched = await getEnergyText(instrumentId, {
          asAt,
          clause,
          page: typeof args.page === "number" ? args.page : undefined,
          store: legalSourceStore,
        });
        const record = upsertAuEnergy(auState, fetched);
        legislationCitationEvents.push(energyCitationEventFromRecord(record));
        const event: AuEnergyToolEvent =
          eventType === "au_get_energy_as_at"
            ? {
                type: "au_get_energy_as_at",
                title_id: instrumentId,
                date: asAt ?? "",
                name: record.name,
                section: clause ?? null,
              }
            : {
                type: "au_get_energy",
                title_id: instrumentId,
                name: record.name,
                section: clause ?? null,
                as_at: record.asAt,
              };
        write(`data: ${JSON.stringify(event)}\n\n`);
        auEnergyEvents.push(event);
        toolResults.push({
          role: "tool",
          tool_call_id: tc.id,
          content: JSON.stringify({
            instrument_id: record.titleId,
            name: record.name,
            version: record.compilationNumber,
            start: record.start,
            end: record.end,
            as_at: record.asAt,
            clause: fetched.clause,
            page: fetched.page,
            page_count: fetched.pageCount,
            url: record.url,
            citationLinks: [
              {
                title_id: record.titleId,
                name: record.name,
                url: record.url,
              },
            ],
            text: fetched.text,
            attribution: fetched.attribution,
            retrieved_via: fetched.retrievedVia ?? null,
            currency_status: fetched.currencyStatus ?? null,
          }),
        });
      } catch (err) {
        const failure = officialSourceToolFailure(
          err,
          err instanceof AuEnergyError
            ? err.message
            : err instanceof Error
              ? err.message
              : "Energy instrument read failed.",
          { legalSourceId: legalSourceAskId("energy", instrumentId) },
        );
        const event: AuEnergyToolEvent =
          eventType === "au_get_energy_as_at"
            ? {
                type: "au_get_energy_as_at",
                title_id: instrumentId,
                date: asAt ?? "",
                section: clause ?? null,
                error: failure.error,
                ...(failure.safeToDisplay ? { safe_to_display: true } : {}),
              }
            : {
                type: "au_get_energy",
                title_id: instrumentId,
                section: clause ?? null,
                error: failure.error,
                ...(failure.safeToDisplay ? { safe_to_display: true } : {}),
              };
        write(`data: ${JSON.stringify(event)}\n\n`);
        auEnergyEvents.push(event);
        toolResults.push({
          role: "tool",
          tool_call_id: tc.id,
          content: failure.content,
        });
      }
    } else if (tc.function.name === AU_ENERGY_TOOL_NAMES.versions) {
      const instrumentId =
        typeof args.instrumentId === "string" ? args.instrumentId : "";
      write(
        `data: ${JSON.stringify({ type: "au_energy_versions_start", title_id: instrumentId })}\n\n`,
      );
      try {
        const versions = await listEnergyVersions(instrumentId);
        const event: AuEnergyToolEvent = {
          type: "au_energy_versions",
          title_id: instrumentId,
          version_count: versions.length,
        };
        write(`data: ${JSON.stringify(event)}\n\n`);
        auEnergyEvents.push(event);
        toolResults.push({
          role: "tool",
          tool_call_id: tc.id,
          content: JSON.stringify({
            instrument_id: instrumentId,
            versions: versions.map(energyVersionSummary),
          }),
        });
      } catch (err) {
        const error =
          err instanceof AuEnergyError
            ? err.message
            : err instanceof Error
              ? err.message
              : "Energy versions lookup failed.";
        const event: AuEnergyToolEvent = {
          type: "au_energy_versions",
          title_id: instrumentId,
          version_count: 0,
          error,
        };
        write(`data: ${JSON.stringify(event)}\n\n`);
        auEnergyEvents.push(event);
        toolResults.push({
          role: "tool",
          tool_call_id: tc.id,
          content: JSON.stringify({ error }),
        });
      }
    } else if (tc.function.name === AU_ENERGY_TOOL_NAMES.findIn) {
      const instrumentId =
        typeof args.instrumentId === "string" ? args.instrumentId : "";
      const query = typeof args.query === "string" ? args.query : "";
      const asAt = typeof args.date === "string" ? args.date : null;
      write(
        `data: ${JSON.stringify({
          type: "au_find_in_energy_start",
          title_id: instrumentId,
          query,
        })}\n\n`,
      );
      const record = getCachedLegislation(auState, instrumentId, asAt);
      if (!record) {
        const error =
          "Instrument has not been fetched in this turn. Call au_get_energy or au_get_energy_as_at first.";
        const event: AuEnergyToolEvent = {
          type: "au_find_in_energy",
          title_id: instrumentId || null,
          query,
          total_matches: 0,
          error,
        };
        write(`data: ${JSON.stringify(event)}\n\n`);
        auEnergyEvents.push(event);
        toolResults.push({
          role: "tool",
          tool_call_id: tc.id,
          content: JSON.stringify({ error }),
        });
      } else {
        const maxResults =
          typeof args.max_results === "number" ? args.max_results : 20;
        const contextChars =
          typeof args.context_chars === "number" ? args.context_chars : 160;
        const { hits, totalMatches } = findTextMatches({
          text: record.fullText,
          query,
          maxResults,
          contextChars,
        });
        const event: AuEnergyToolEvent = {
          type: "au_find_in_energy",
          title_id: record.titleId,
          query,
          total_matches: totalMatches,
          name: record.name,
        };
        write(`data: ${JSON.stringify(event)}\n\n`);
        auEnergyEvents.push(event);
        toolResults.push({
          role: "tool",
          tool_call_id: tc.id,
          content: JSON.stringify({
            instrument_id: record.titleId,
            name: record.name,
            url: record.url,
            query,
            total_matches: totalMatches,
            matches: hits,
            citationLinks: [
              {
                title_id: record.titleId,
                name: record.name,
                url: record.url,
              },
            ],
          }),
        });
      }
    } else if (tc.function.name === AU_VIC_LEGISLATION_TOOL_NAMES.search) {
      const query = typeof args.query === "string" ? args.query : "";
      write(
        `data: ${JSON.stringify({ type: "au_search_vic_legislation_start", query })}\n\n`,
      );
      try {
        const titles = await searchVicLegislation(
          query,
          { limit: typeof args.limit === "number" ? args.limit : undefined },
        );
        const event: AuVicLegislationToolEvent = {
          type: "au_search_vic_legislation",
          query,
          result_count: titles.length,
        };
        write(`data: ${JSON.stringify(event)}\n\n`);
        auVicLegislationEvents.push(event);
        toolResults.push({
          role: "tool",
          tool_call_id: tc.id,
          content: JSON.stringify({
            count: titles.length,
            titles: titles.map((title) => ({
              id: title.id,
              name: title.name,
              collection: title.collection,
              url: title.url,
            })),
            citationLinks: titles.map((title) => ({
              title_id: title.id,
              name: title.name,
              url: title.url,
            })),
          }),
        });
      } catch (err) {
        const error =
          err instanceof AuVicError
            ? err.message
            : err instanceof Error
              ? err.message
              : "Victorian legislation search failed.";
        const event: AuVicLegislationToolEvent = {
          type: "au_search_vic_legislation",
          query,
          result_count: 0,
          error,
        };
        write(`data: ${JSON.stringify(event)}\n\n`);
        auVicLegislationEvents.push(event);
        toolResults.push({
          role: "tool",
          tool_call_id: tc.id,
          content: JSON.stringify({ error }),
        });
      }
    } else if (
      tc.function.name === AU_VIC_LEGISLATION_TOOL_NAMES.get ||
      tc.function.name === AU_VIC_LEGISLATION_TOOL_NAMES.getAsAt
    ) {
      const titleId = typeof args.titleId === "string" ? args.titleId : "";
      const asAt =
        tc.function.name === AU_VIC_LEGISLATION_TOOL_NAMES.getAsAt &&
        typeof args.date === "string"
          ? args.date
          : undefined;
      const section =
        typeof args.section === "string" ? args.section : undefined;
      const eventType =
        tc.function.name === AU_VIC_LEGISLATION_TOOL_NAMES.getAsAt
          ? "au_get_vic_legislation_as_at"
          : "au_get_vic_legislation";
      write(
        `data: ${JSON.stringify({
          type: `${eventType}_start`,
          title_id: titleId,
          ...(asAt ? { date: asAt } : {}),
          ...(section ? { section } : {}),
        })}\n\n`,
      );
      try {
        const fetched = await getVicLegislationText(titleId, {
          asAt,
          section,
          page: typeof args.page === "number" ? args.page : undefined,
          store: legalSourceStore,
        });
        const record = upsertAuVicLegislation(auState, fetched);
        legislationCitationEvents.push(vicCitationEventFromRecord(record));
        const event: AuVicLegislationToolEvent =
          eventType === "au_get_vic_legislation_as_at"
            ? {
                type: "au_get_vic_legislation_as_at",
                title_id: titleId,
                date: asAt ?? "",
                name: record.name,
                section: section ?? null,
              }
            : {
                type: "au_get_vic_legislation",
                title_id: titleId,
                name: record.name,
                section: section ?? null,
                as_at: record.asAt,
              };
        write(`data: ${JSON.stringify(event)}\n\n`);
        auVicLegislationEvents.push(event);
        toolResults.push({
          role: "tool",
          tool_call_id: tc.id,
          content: JSON.stringify({
            title_id: record.titleId,
            name: record.name,
            version: record.compilationNumber,
            start: record.start,
            end: record.end,
            as_at: record.asAt,
            section: fetched.section,
            page: fetched.page,
            page_count: fetched.pageCount,
            url: record.url,
            citationLinks: [
              {
                title_id: record.titleId,
                name: record.name,
                url: record.url,
              },
            ],
            text: fetched.text,
            attribution: fetched.attribution,
          }),
        });
      } catch (err) {
        const failure = officialSourceToolFailure(
          err,
          err instanceof AuVicError
            ? err.message
            : err instanceof Error
              ? err.message
              : "Victorian legislation read failed.",
          { legalSourceId: legalSourceAskId("vic_legislation", titleId) },
        );
        const event: AuVicLegislationToolEvent =
          eventType === "au_get_vic_legislation_as_at"
            ? {
                type: "au_get_vic_legislation_as_at",
                title_id: titleId,
                date: asAt ?? "",
                section: section ?? null,
                error: failure.error,
                ...(failure.safeToDisplay ? { safe_to_display: true } : {}),
              }
            : {
                type: "au_get_vic_legislation",
                title_id: titleId,
                section: section ?? null,
                error: failure.error,
                ...(failure.safeToDisplay ? { safe_to_display: true } : {}),
              };
        write(`data: ${JSON.stringify(event)}\n\n`);
        auVicLegislationEvents.push(event);
        toolResults.push({
          role: "tool",
          tool_call_id: tc.id,
          content: failure.content,
        });
      }
    } else if (tc.function.name === AU_VIC_LEGISLATION_TOOL_NAMES.versions) {
      const titleId = typeof args.titleId === "string" ? args.titleId : "";
      write(
        `data: ${JSON.stringify({ type: "au_vic_legislation_versions_start", title_id: titleId })}\n\n`,
      );
      try {
        const { versions } = await listVicVersions(titleId);
        const event: AuVicLegislationToolEvent = {
          type: "au_vic_legislation_versions",
          title_id: titleId,
          version_count: versions.length,
        };
        write(`data: ${JSON.stringify(event)}\n\n`);
        auVicLegislationEvents.push(event);
        toolResults.push({
          role: "tool",
          tool_call_id: tc.id,
          content: JSON.stringify({
            title_id: titleId,
            versions: versions.map(vicVersionSummary),
          }),
        });
      } catch (err) {
        const error =
          err instanceof AuVicError
            ? err.message
            : err instanceof Error
              ? err.message
              : "Victorian legislation versions lookup failed.";
        const event: AuVicLegislationToolEvent = {
          type: "au_vic_legislation_versions",
          title_id: titleId,
          version_count: 0,
          error,
        };
        write(`data: ${JSON.stringify(event)}\n\n`);
        auVicLegislationEvents.push(event);
        toolResults.push({
          role: "tool",
          tool_call_id: tc.id,
          content: JSON.stringify({ error }),
        });
      }
    } else if (tc.function.name === AU_VIC_LEGISLATION_TOOL_NAMES.findIn) {
      const titleId = typeof args.titleId === "string" ? args.titleId : "";
      const query = typeof args.query === "string" ? args.query : "";
      const asAt = typeof args.date === "string" ? args.date : null;
      write(
        `data: ${JSON.stringify({
          type: "au_find_in_vic_legislation_start",
          title_id: titleId,
          query,
        })}\n\n`,
      );
      const record = getCachedLegislation(auState, titleId, asAt);
      if (!record) {
        const error =
          "Title has not been fetched in this turn. Call au_get_vic_legislation or au_get_vic_legislation_as_at first.";
        const event: AuVicLegislationToolEvent = {
          type: "au_find_in_vic_legislation",
          title_id: titleId || null,
          query,
          total_matches: 0,
          error,
        };
        write(`data: ${JSON.stringify(event)}\n\n`);
        auVicLegislationEvents.push(event);
        toolResults.push({
          role: "tool",
          tool_call_id: tc.id,
          content: JSON.stringify({ error }),
        });
      } else {
        const maxResults =
          typeof args.max_results === "number" ? args.max_results : 20;
        const contextChars =
          typeof args.context_chars === "number" ? args.context_chars : 160;
        const { hits, totalMatches } = findTextMatches({
          text: record.fullText,
          query,
          maxResults,
          contextChars,
        });
        const event: AuVicLegislationToolEvent = {
          type: "au_find_in_vic_legislation",
          title_id: record.titleId,
          query,
          total_matches: totalMatches,
          name: record.name,
        };
        write(`data: ${JSON.stringify(event)}\n\n`);
        auVicLegislationEvents.push(event);
        toolResults.push({
          role: "tool",
          tool_call_id: tc.id,
          content: JSON.stringify({
            title_id: record.titleId,
            name: record.name,
            url: record.url,
            query,
            total_matches: totalMatches,
            matches: hits,
            citationLinks: [
              {
                title_id: record.titleId,
                name: record.name,
                url: record.url,
              },
            ],
          }),
        });
      }
    } else if (tc.function.name === AU_CASE_LAW_TOOL_NAMES.search) {
      const query = typeof args.query === "string" ? args.query : "";
      write(
        `data: ${JSON.stringify({ type: "au_search_case_law_start", query })}\n\n`,
      );
      try {
        const cases = await searchAuCases(query, {
          limit: typeof args.limit === "number" ? args.limit : undefined,
        });
        const event: AuCaseLawToolEvent = {
          type: "au_search_case_law",
          query,
          result_count: cases.length,
        };
        write(`data: ${JSON.stringify(event)}\n\n`);
        auCaseLawEvents.push(event);
        toolResults.push({
          role: "tool",
          tool_call_id: tc.id,
          content: JSON.stringify({
            count: cases.length,
            cases: cases.map((row) => ({
              id: row.id,
              citation: row.citation,
              name: row.name,
              court: row.court,
              url: row.url,
            })),
            citationLinks: cases.map((row) => ({
              title_id: row.id,
              name: row.name,
              url: row.url,
            })),
          }),
        });
      } catch (err) {
        const error =
          err instanceof AuCaseError
            ? err.message
            : err instanceof Error
              ? err.message
              : "Australian case-law search failed.";
        const event: AuCaseLawToolEvent = {
          type: "au_search_case_law",
          query,
          result_count: 0,
          error,
        };
        write(`data: ${JSON.stringify(event)}\n\n`);
        auCaseLawEvents.push(event);
        toolResults.push({
          role: "tool",
          tool_call_id: tc.id,
          content: JSON.stringify({ error }),
        });
      }
    } else if (tc.function.name === AU_CASE_LAW_TOOL_NAMES.get) {
      const caseId = typeof args.caseId === "string" ? args.caseId : "";
      const paragraph =
        typeof args.paragraph === "string" ? args.paragraph : undefined;
      write(
        `data: ${JSON.stringify({
          type: "au_get_case_start",
          title_id: caseId,
          ...(paragraph ? { section: paragraph } : {}),
        })}\n\n`,
      );
      try {
        const fetched = await getAuCase(caseId, {
          paragraph,
          page: typeof args.page === "number" ? args.page : undefined,
          store: legalSourceStore,
        });
        const record = upsertAuCase(auState, fetched);
        legislationCitationEvents.push(caseCitationEventFromAuRecord(record));
        const event: AuCaseLawToolEvent = {
          type: "au_get_case",
          title_id: record.titleId,
          name: record.name,
          section: paragraph ?? null,
        };
        write(`data: ${JSON.stringify(event)}\n\n`);
        auCaseLawEvents.push(event);
        toolResults.push({
          role: "tool",
          tool_call_id: tc.id,
          content: JSON.stringify({
            case_id: record.titleId,
            citation: record.registerId,
            name: record.name,
            court: record.compilationNumber,
            paragraph: fetched.section,
            page: fetched.page,
            page_count: fetched.pageCount,
            url: record.url,
            citationLinks: [
              {
                title_id: record.titleId,
                name: record.name,
                url: record.url,
              },
            ],
            text: fetched.text,
            attribution: fetched.attribution,
          }),
        });
      } catch (err) {
        const failure = officialSourceToolFailure(
          err,
          err instanceof AuCaseError
            ? err.message
            : err instanceof Error
              ? err.message
              : "Australian case read failed.",
          { legalSourceId: legalSourceAskId("case_law", caseId) },
        );
        const event: AuCaseLawToolEvent = {
          type: "au_get_case",
          title_id: caseId,
          section: paragraph ?? null,
          error: failure.error,
          ...(failure.safeToDisplay ? { safe_to_display: true } : {}),
        };
        write(`data: ${JSON.stringify(event)}\n\n`);
        auCaseLawEvents.push(event);
        toolResults.push({
          role: "tool",
          tool_call_id: tc.id,
          content: failure.content,
        });
      }
    } else if (tc.function.name === AU_CASE_LAW_TOOL_NAMES.findIn) {
      const caseId = typeof args.caseId === "string" ? args.caseId : "";
      const query = typeof args.query === "string" ? args.query : "";
      write(
        `data: ${JSON.stringify({
          type: "au_find_in_case_start",
          title_id: caseId,
          query,
        })}\n\n`,
      );
      const record = getCachedLegislation(auState, caseId, null);
      if (!record) {
        const error =
          "Case has not been fetched in this turn. Call au_get_case first.";
        const event: AuCaseLawToolEvent = {
          type: "au_find_in_case",
          title_id: caseId || null,
          query,
          total_matches: 0,
          error,
        };
        write(`data: ${JSON.stringify(event)}\n\n`);
        auCaseLawEvents.push(event);
        toolResults.push({
          role: "tool",
          tool_call_id: tc.id,
          content: JSON.stringify({ error }),
        });
      } else {
        const maxResults =
          typeof args.max_results === "number" ? args.max_results : 20;
        const contextChars =
          typeof args.context_chars === "number" ? args.context_chars : 160;
        const { hits, totalMatches } = findTextMatches({
          text: record.fullText,
          query,
          maxResults,
          contextChars,
        });
        const event: AuCaseLawToolEvent = {
          type: "au_find_in_case",
          title_id: record.titleId,
          query,
          total_matches: totalMatches,
          name: record.name,
        };
        write(`data: ${JSON.stringify(event)}\n\n`);
        auCaseLawEvents.push(event);
        toolResults.push({
          role: "tool",
          tool_call_id: tc.id,
          content: JSON.stringify({
            case_id: record.titleId,
            name: record.name,
            url: record.url,
            query,
            total_matches: totalMatches,
            matches: hits,
            citationLinks: [
              {
                title_id: record.titleId,
                name: record.name,
                url: record.url,
              },
            ],
          }),
        });
      }
    } else if (tc.function.name === "edit_document" && docIndex) {
      const rawDocId = args.doc_id as string;
      const editsRaw = args.edits as unknown[] | undefined;
      const docId = resolveDocLabel(rawDocId, docStore, docIndex) ?? rawDocId;
      const docInfo = docStore.get(docId);
      const indexed = docIndex?.[docId];

      const emitEditError = (
        filename: string,
        documentId: string,
        error: string,
      ) => {
        // Surface the failure as a failed "Edited" block in the UI
        // (start → done-with-error) so it matches the shape the
        // success/late-failure paths already use.
        write(
          `data: ${JSON.stringify({
            type: "doc_edited_start",
            filename,
          })}\n\n`,
        );
        write(
          `data: ${JSON.stringify({
            type: "doc_edited",
            filename,
            document_id: documentId,
            version_id: "",
            download_url: "",
            annotations: [],
            error,
          })}\n\n`,
        );
      };

      if (
        docInfo?.source_kind === "library_template" ||
        docInfo?.source_kind === "workflow_asset"
      ) {
        const err =
          "Templates and workflow assets cannot be edited directly. Call replicate_document with a new_filename, then edit the returned copy.";
        emitEditError(docInfo.filename, indexed?.document_id ?? "", err);
        toolResults.push({
          role: "tool",
          tool_call_id: tc.id,
          content: JSON.stringify({ error: err }),
        });
      } else if (!docInfo || !indexed) {
        const err = `Document '${docId}' not found in this chat's attachments.`;
        emitEditError(docId, indexed?.document_id ?? "", err);
        toolResults.push({
          role: "tool",
          tool_call_id: tc.id,
          content: JSON.stringify({ error: err }),
        });
      } else if (!Array.isArray(editsRaw) || editsRaw.length === 0) {
        const err = "edits array is required and must not be empty.";
        emitEditError(docInfo.filename, indexed.document_id, err);
        toolResults.push({
          role: "tool",
          tool_call_id: tc.id,
          content: JSON.stringify({ error: err }),
        });
      } else if (docInfo.file_type !== "docx") {
        const err = "edit_document only supports .docx files.";
        emitEditError(docInfo.filename, indexed.document_id, err);
        toolResults.push({
          role: "tool",
          tool_call_id: tc.id,
          content: JSON.stringify({ error: err }),
        });
      } else {
        const edits: EditInput[] = (editsRaw as Record<string, unknown>[]).map(
          (e) => ({
            find: String(e.find ?? ""),
            replace: String(e.replace ?? ""),
            context_before: String(e.context_before ?? ""),
            context_after: String(e.context_after ?? ""),
            reason: e.reason ? String(e.reason) : undefined,
          }),
        );
        // A stop while this waits behind another edit of the document ends
        // the wait (runUnlessAborted resolves to null): the edit is skipped.
        const result = await documentLocks.runUnlessAborted(
          indexed.document_id,
          options.signal,
          async () => {
            if (stopped()) return null;
            // Announce the edit only once it is about to run: a turn stopped
            // while this call waited on the lock must not leave an "Editing"
            // card behind.
            write(
              `data: ${JSON.stringify({
                type: "doc_edited_start",
                filename: docInfo.filename,
              })}\n\n`,
            );
            const edited = await runEditDocument({
              documentId: indexed.document_id,
              userId,
              userEmail: options.userEmail ?? null,
              edits,
              db,
              reuseVersion: turnEditState?.get(indexed.document_id),
              signal: options.signal,
            });
            // Stopped while the source downloaded: nothing was written.
            if (!edited.ok && stopped()) return null;
            if (edited.ok) {
              turnEditState?.set(indexed.document_id, {
                versionId: edited.version_id,
                versionNumber: edited.version_number,
                storagePath: edited.storage_path,
              });
            }
            return edited;
          },
        );
        if (!result) break;

        if (result.ok) {
          clearTurnReadsForDocument(turnReadState, indexed.document_id);
          // Keep the chat-local doc label pointed at the latest
          // edited version so any follow-up read_document call in
          // the same assistant turn reads and cites the same bytes.
          if (docIndex[docId]) {
            docIndex[docId] = {
              ...docIndex[docId],
              version_id: result.version_id,
              version_number: result.version_number,
            };
          }
          const currentDocStore = docStore.get(docId);
          if (currentDocStore) {
            docStore.set(docId, {
              ...currentDocStore,
              search_source: undefined,
              storage_path: result.storage_path,
            });
          }
          const payload: DocEditedResult = {
            filename: docInfo.filename,
            document_id: indexed.document_id,
            version_id: result.version_id,
            version_number: result.version_number,
            download_url: result.download_url,
            annotations: result.annotations,
          };
          docsEdited.push(payload);
          write(
            `data: ${JSON.stringify({
              type: "doc_edited",
              ...payload,
            })}\n\n`,
          );
          toolResults.push({
            role: "tool",
            tool_call_id: tc.id,
            content: JSON.stringify({
              ok: true,
              doc_id: docId,
              document_id: indexed.document_id,
              version_id: result.version_id,
              version_number: result.version_number,
              applied: result.annotations.length,
              errors: result.errors,
              author: result.author,
              next_required_action: [
                `Tracked changes from this edit are attributed to "${result.author}", the signed-in user's name. Word shows that name on the markup. Do not say the author cannot be set.`,
                `The edited document remains available as doc_id "${docId}".`,
                `Before making factual claims about the edited document's final contents, call read_document with doc_id "${docId}" and base the response on that returned text.`,
                `Do not include download links or URLs in your prose response; the edited document card is shown automatically by the UI.`,
                `If you describe specific content from the edited document, cite it with [N] markers and a final <CITATIONS> block using doc_id "${docId}".`,
              ].join(" "),
            }),
          });
        } else {
          write(
            `data: ${JSON.stringify({
              type: "doc_edited",
              filename: docInfo.filename,
              document_id: indexed.document_id,
              version_id: "",
              download_url: "",
              annotations: [],
              error: result.error,
            })}\n\n`,
          );
          toolResults.push({
            role: "tool",
            tool_call_id: tc.id,
            content: JSON.stringify({
              ok: false,
              error: result.error,
            }),
          });
        }
      }
    } else if (tc.function.name === "comment_document" && docIndex) {
      const rawDocId = args.doc_id as string;
      const commentsRaw = args.comments as unknown[] | undefined;
      const docId = resolveDocLabel(rawDocId, docStore, docIndex) ?? rawDocId;
      const docInfo = docStore.get(docId);
      const indexed = docIndex?.[docId];
      const fail = (error: string) => {
        toolResults.push({
          role: "tool",
          tool_call_id: tc.id,
          content: JSON.stringify({ ok: false, error }),
        });
      };
      if (
        docInfo?.source_kind === "library_template" ||
        docInfo?.source_kind === "workflow_asset"
      ) {
        fail(
          "Templates and workflow assets cannot be commented on directly. Call replicate_document with a new_filename, then comment on the returned copy.",
        );
      } else if (!docInfo || !indexed) {
        fail(`Document '${docId}' not found in this chat's attachments.`);
      } else if (!Array.isArray(commentsRaw) || commentsRaw.length === 0) {
        fail("comments array is required and must not be empty.");
      } else if (docInfo.file_type !== "docx") {
        fail("comment_document only supports .docx files.");
      } else {
        const comments = (commentsRaw as Record<string, unknown>[]).map((row) => ({
          anchor: String(row.anchor ?? ""),
          context_before: row.context_before ? String(row.context_before) : "",
          context_after: row.context_after ? String(row.context_after) : "",
          text: String(row.text ?? ""),
          parent_id: row.parent_id ? String(row.parent_id) : undefined,
        }));
        const reuseVersion = turnEditState?.get(indexed.document_id);
        const result = await runCommentDocument({
          documentId: indexed.document_id,
          filename: docInfo.filename,
          userId,
          comments,
          db,
          reuseVersion,
        });
        if (result.ok) {
          turnEditState?.set(indexed.document_id, {
            versionId: result.version_id,
            versionNumber: result.version_number,
            storagePath: result.storage_path,
          });
          clearTurnReadsForDocument(turnReadState, indexed.document_id);
          if (docIndex[docId]) {
            docIndex[docId] = {
              ...docIndex[docId],
              version_id: result.version_id,
              version_number: result.version_number,
            };
          }
          const currentDocStore = docStore.get(docId);
          if (currentDocStore) {
            docStore.set(docId, {
              ...currentDocStore,
              storage_path: result.storage_path,
            });
          }
          write(
            `data: ${JSON.stringify({
              type: "doc_edited",
              filename: result.filename,
              document_id: indexed.document_id,
              version_id: result.version_id,
              version_number: result.version_number,
              download_url: result.download_url,
              annotations: [],
            })}\n\n`,
          );
          toolResults.push({
            role: "tool",
            tool_call_id: tc.id,
            content: JSON.stringify({
              ok: true,
              doc_id: docId,
              document_id: indexed.document_id,
              version_id: result.version_id,
              comments: result.comments,
              errors: result.errors,
              next_required_action: `The commented document remains available as doc_id "${docId}". Call read_document if you need to see the comments as they now stand.`,
            }),
          });
        } else {
          fail(result.error);
        }
      }
    } else if (tc.function.name === "replicate_document" && docIndex) {
      const rawDocId = args.doc_id as string;
      const requestedFilename =
        typeof args.new_filename === "string" && args.new_filename.trim()
          ? args.new_filename.trim()
          : null;
      const requestedCount =
        typeof args.count === "number" && Number.isFinite(args.count)
          ? Math.max(1, Math.min(20, Math.floor(args.count)))
          : 1;
      const sourceLabel =
        resolveDocLabel(rawDocId, docStore, docIndex) ?? rawDocId;
      const sourceInfo = docStore.get(sourceLabel);
      const sourceIndexed = docIndex[sourceLabel];
      const sourceFilename = sourceInfo?.filename ?? rawDocId;

      write(
        `data: ${JSON.stringify({
          type: "doc_replicate_start",
          filename: sourceFilename,
          count: requestedCount,
        })}\n\n`,
      );

      const fail = (error: string) => {
        write(
          `data: ${JSON.stringify({
            type: "doc_replicated",
            filename: sourceFilename,
            count: requestedCount,
            copies: [],
            error,
          })}\n\n`,
        );
        toolResults.push({
          role: "tool",
          tool_call_id: tc.id,
          content: JSON.stringify({ ok: false, error }),
        });
      };

      const isImmutableSource =
        sourceInfo?.source_kind === "library_template" ||
        sourceInfo?.source_kind === "workflow_asset";

      if (!sourceInfo) {
        fail(`Document '${rawDocId}' is not available in this chat.`);
      } else if (
        !sourceIndexed &&
        sourceInfo.source_kind !== "workflow_asset"
      ) {
        fail(`Document '${rawDocId}' is not available in this chat.`);
      } else if (isImmutableSource && !requestedFilename) {
        fail(
          "A new_filename is required when copying a Library Template or workflow asset.",
        );
      } else {
        try {
          // Pull the active version once — every copy gets the
          // same starting bytes (with any accepted tracked
          // changes rolled in), no point re-fetching per copy.
          const active = sourceIndexed
            ? await loadActiveVersion(sourceIndexed.document_id, db)
            : null;
          const sourcePath = active?.storage_path ?? sourceInfo.storage_path;
          const sourcePdfPath = active?.pdf_storage_path ?? null;
          const raw = await downloadFile(sourcePath);
          let pdfBytes = sourcePdfPath
            ? await downloadFileIfAvailable(sourcePdfPath)
            : null;
          if (!raw) {
            fail("Could not read the source document's bytes from storage.");
          } else {
            // Only reached when the source has no rendition to copy — the one
            // branch of replicate that pays for LibreOffice, so it's the branch
            // the conversion queue takes over when the flag is on: copies are
            // inserted without a rendition and a per-copy job fills it in.
            let deferCopyConversion = false;
            if (!pdfBytes && sourceInfo.file_type.toLowerCase() === "pdf") {
              pdfBytes = raw;
            } else if (!pdfBytes && shouldConvertToPdf(sourceInfo.file_type)) {
              if (process.env.ASYNC_DOCUMENT_CONVERSION === "true") {
                deferCopyConversion = true;
              } else {
                try {
                  const converted = await docxToPdf(Buffer.from(raw));
                  pdfBytes = converted.buffer.slice(
                    converted.byteOffset,
                    converted.byteOffset + converted.byteLength,
                  ) as ArrayBuffer;
                } catch (conversionError) {
                  devLog(
                    `[replicate_document] Office→PDF conversion failed for ${sourceFilename}:`,
                    conversionError,
                  );
                }
              }
            }
            // Build N filenames. With count=1 keep the
            // pre-existing "(copy)" suffix; with count>1 use
            // numbered "(1)", "(2)" suffixes.
            const srcExt = sourceInfo.filename.match(/\.[^./\\]+$/)?.[0] ?? "";
            const baseStem = (() => {
              if (requestedFilename) {
                return requestedFilename.replace(/\.[^./\\]+$/, "");
              }
              return sourceInfo.filename.replace(/\.[^./\\]+$/, "");
            })();
            const filenames: string[] = [];
            for (let n = 1; n <= requestedCount; n++) {
              const suffix =
                requestedCount === 1
                  ? requestedFilename
                    ? ""
                    : " (copy)"
                  : ` (${n})`;
              filenames.push(`${baseStem}${suffix}${srcExt}`);
            }

            // Pre-generate the document ids client-side (mirrors
            // persistGeneratedFile) so every copy's bytes can be
            // uploaded BEFORE any documents row exists: a failure
            // mid-flight then leaves orphaned storage objects, never
            // a user-visible "ready" library row without content.
            const newDocs = filenames.map((fn) => ({
              id: crypto.randomUUID(),
              filename: fn,
            }));
            const contentType = contentTypeForDocumentType(
              sourceInfo.file_type,
            );

            // Nothing is written before this point.
            if (stopped()) break;
            // Parallel uploads: the doc bytes (and PDF
            // rendition if any) for every new copy.
            const uploadJobs: Promise<unknown>[] = [];
            const newKeys: string[] = [];
            const newPdfKeys: (string | null)[] = [];
            for (const d of newDocs) {
              const key = storageKey(userId, d.id, d.filename);
              newKeys.push(key);
              uploadJobs.push(uploadFile(key, raw, contentType));
              if (pdfBytes) {
                const pdfKey = convertedPdfKey(userId, d.id);
                newPdfKeys.push(pdfKey);
                uploadJobs.push(
                  uploadFile(pdfKey, pdfBytes, "application/pdf"),
                );
              } else {
                newPdfKeys.push(null);
              }
            }
            await Promise.all(uploadJobs);

            // Bytes are durable; now record the rows in one
            // round-trip per table.
            const docRows = newDocs.map((d) => ({
              id: d.id,
              project_id: projectId ?? null,
              // Outside a project: the conversation's organization. Inside
              // one the database stamps the project's.
              org_id: options.orgId ?? null,
              user_id: userId,
              status: "ready",
              library_kind: "file",
              library_folder_id: null,
            }));
            const { data: insertedDocs, error: docErr } = await db
              .from("documents")
              .insert(docRows)
              .select("id");
            if (
              docErr ||
              !insertedDocs ||
              insertedDocs.length !== newDocs.length
            ) {
              console.error(
                "[replicate-document] failed to record documents",
                reportToolFailure(docErr ?? new Error("document insert returned a short result")),
              );
              fail("Failed to record replicated documents");
            } else {
              // Bulk insert N versions in one round-trip.
              const versionRows = newDocs.map((d, idx) => ({
                document_id: d.id,
                storage_path: newKeys[idx],
                pdf_storage_path: newPdfKeys[idx],
                source: "upload",
                version_number: 1,
                filename: d.filename,
                file_type: active?.file_type ?? sourceInfo.file_type,
                // From `raw`, not `active`, so size and hash always describe
                // the same bytes. A verifier that stats a file before hashing
                // it must not see a size that disagrees with content_sha256.
                size_bytes: raw.byteLength,
                page_count: active?.page_count ?? null,
                textless_page_count: active?.textless_page_count ?? null,
                content_sha256: contentSha256(raw),
              }));
              const { data: insertedVersions, error: verErr } = await createDocumentVersions(db, versionRows);
              if (
                verErr ||
                !insertedVersions ||
                insertedVersions.length !== newDocs.length
              ) {
                // Roll the documents rows back so no version-less
                // "ready" rows stay visible in the library
                // (best-effort; the bytes are already uploaded).
                await db
                  .from("documents")
                  .delete()
                  .in(
                    "id",
                    newDocs.map((d) => d.id),
                  );
                console.error(
                  "[replicate-document] failed to record document versions",
                  reportToolFailure(verErr ?? new Error("version insert returned a short result")),
                );
                fail("Failed to record replicated document versions");
              } else {
                const versionByDocId = new Map<string, string>();
                for (const v of insertedVersions as {
                  id: string;
                  document_id: string;
                }[]) {
                  versionByDocId.set(v.document_id, v.id);
                }

                const failedCopies: { filename: string; error: string }[] = [];
                const linkedDocIds = new Set(newDocs.map((doc) => doc.id));

                // Register every successful copy under a fresh
                // doc-N slug so the model can edit/read any of
                // them in the same turn.
                const existingLabels = new Set(Object.keys(docIndex));
                const copies: {
                  new_filename: string;
                  document_id: string;
                  version_id: string;
                }[] = [];
                const toolPayloadCopies: {
                  doc_id: string;
                  document_id: string;
                  version_id: string;
                  filename: string;
                  download_url: string;
                }[] = [];
                for (let idx = 0; idx < newDocs.length; idx++) {
                  const d = newDocs[idx];
                  const newKey = newKeys[idx];
                  const versionId = versionByDocId.get(d.id);
                  if (!versionId || !linkedDocIds.has(d.id)) continue;
                  if (deferCopyConversion) {
                    // Rendition rides the queue (deduped on convert:<versionId>,
                    // retried with backoff). finalizeDocumentStatus: false —
                    // the copy was inserted "ready" and stays usable from its
                    // raw bytes; a rendition failure must not flip it to
                    // "error". Enqueue failure degrades to today's
                    // conversion-failure behavior: a copy with no rendition.
                    try {
                      await enqueueConversion({
                        documentId: d.id,
                        versionId,
                        userId,
                        storagePath: newKey,
                        fileType: active?.file_type ?? sourceInfo.file_type,
                        pdfKey: convertedPdfKey(userId, d.id),
                        finalizeDocumentStatus: false,
                      });
                    } catch (enqueueError) {
                      devLog(
                        `[replicate_document] rendition enqueue failed for ${d.filename}:`,
                        enqueueError,
                      );
                    }
                  }
                  const slug = allocateNextDocLabel(existingLabels);
                  docIndex[slug] = {
                    document_id: d.id,
                    filename: d.filename,
                    version_id: versionId,
                    version_number: 1,
                  };
                  docStore.set(slug, {
                    storage_path: newKey,
                    file_type: sourceInfo.file_type,
                    filename: d.filename,
                    source_kind: "document",
                  });
                  copies.push({
                    new_filename: d.filename,
                    document_id: d.id,
                    version_id: versionId,
                  });
                  toolPayloadCopies.push({
                    doc_id: slug,
                    document_id: d.id,
                    version_id: versionId,
                    filename: d.filename,
                    download_url: buildDownloadUrl(newKey, d.filename),
                  });
                }

                if (copies.length === 0) {
                  fail(
                    `Failed to finalize replicated copies: ${failedCopies[0]?.error ?? "unknown"}`,
                  );
                } else {
                  write(
                    `data: ${JSON.stringify({
                      type: "doc_replicated",
                      filename: sourceFilename,
                      count: copies.length,
                      copies,
                    })}\n\n`,
                  );
                  docsReplicated.push({
                    filename: sourceFilename,
                    count: copies.length,
                    copies,
                  });
                  toolResults.push({
                    role: "tool",
                    tool_call_id: tc.id,
                    content: JSON.stringify({
                      ok: true,
                      count: copies.length,
                      saved_to: projectId
                        ? "project_documents"
                        : "library_files",
                      copies: toolPayloadCopies,
                      // Copies that uploaded but could not be linked
                      // to their version are reported, not silently
                      // dropped from an ok:true result.
                      ...(failedCopies.length > 0
                        ? { failed_copies: failedCopies }
                        : {}),
                    }),
                  });
                }
              }
            }
          }
        } catch (e) {
          console.error("[replicate-document] failed", reportToolFailure(e));
          fail("replicate_document failed");
        }
      }
    } else if (tc.function.name === "finalize_document" && docIndex) {
      const rawDocId = args.doc_id as string;
      const requestedFilename =
        typeof args.new_filename === "string" && args.new_filename.trim()
          ? args.new_filename.trim()
          : null;
      const docId = resolveDocLabel(rawDocId, docStore, docIndex) ?? rawDocId;
      const docInfo = docStore.get(docId);
      const indexed = docIndex[docId];
      const sourceFilename = docInfo?.filename ?? rawDocId;

      write(
        `data: ${JSON.stringify({
          type: "doc_finalized_start",
          filename: sourceFilename,
        })}\n\n`,
      );
      const fail = (error: string) => {
        write(
          `data: ${JSON.stringify({
            type: "doc_finalized",
            filename: sourceFilename,
            document_id: "",
            version_id: "",
            version_number: null,
            source_document_id: indexed?.document_id ?? "",
            source_filename: sourceFilename,
            download_url: "",
            accepted: 0,
            comments_removed: 0,
            error,
          })}\n\n`,
        );
        toolResults.push({
          role: "tool",
          tool_call_id: tc.id,
          content: JSON.stringify({ ok: false, error }),
        });
      };

      if (!docInfo || !indexed) {
        fail(`Document '${rawDocId}' is not available in this chat.`);
      } else if (docInfo.file_type?.toLowerCase() !== "docx") {
        fail("finalize_document only supports .docx files.");
      } else if (
        docInfo.source_kind === "library_template" ||
        docInfo.source_kind === "workflow_asset"
      ) {
        fail(
          "Templates and workflow assets carry no redline to accept. Call replicate_document to work from a copy.",
        );
      } else {
        const result = await runFinalizeDocument({
          sourceDocumentId: indexed.document_id,
          sourceFilename: docInfo.filename,
          userId,
          projectId: projectId ?? null,
          newFilename: requestedFilename,
          db,
        });
        if (!result.ok) {
          fail(result.error);
        } else {
          const slug = allocateNextDocLabel(new Set(Object.keys(docIndex)));
          docIndex[slug] = {
            document_id: result.document_id,
            filename: result.filename,
            version_id: result.version_id,
            version_number: result.version_number,
          };
          docStore.set(slug, {
            storage_path: storageKey(userId, result.document_id, result.filename),
            file_type: "docx",
            filename: result.filename,
            source_kind: "document",
          });
          const payload: DocFinalizedResult = {
            filename: result.filename,
            document_id: result.document_id,
            version_id: result.version_id,
            version_number: result.version_number,
            source_document_id: result.source_document_id,
            source_filename: result.source_filename,
            download_url: result.download_url,
            accepted: result.accepted,
            comments_removed: result.comments_removed,
          };
          docsFinalized.push(payload);
          write(
            `data: ${JSON.stringify({ type: "doc_finalized", ...payload })}\n\n`,
          );
          toolResults.push({
            role: "tool",
            tool_call_id: tc.id,
            content: JSON.stringify({
              ok: true,
              doc_id: slug,
              document_id: result.document_id,
              version_id: result.version_id,
              filename: result.filename,
              accepted: result.accepted,
              comments_removed: result.comments_removed,
              saved_to: projectId ? "project_documents" : "library_files",
              next_required_action: [
                `The clean copy is available as doc_id "${slug}"; the source "${docId}" still carries its redline.`,
                `To show only your own changes, call edit_document on "${slug}".`,
                `Do not include download links or URLs in your prose response; the document card is shown automatically by the UI.`,
              ].join(" "),
            }),
          });
        }
      }
    } else if (tc.function.name === "generate_docx") {
      const title = args.title as string;
      const landscape = !!args.landscape;
      // `=== true` is intentional: missing, null, or malformed values must
      // not enable numbering.
      const numberSections = args.numberSections === true;
      devLog(
        `[generate_docx] title="${title}" landscape=${landscape} args.landscape=${args.landscape}`,
      );
      const previewFilename = safeGeneratedFilename(title, "docx");
      write(
        `data: ${JSON.stringify({ type: "doc_created_start", filename: previewFilename })}\n\n`,
      );
      const result = await generateDocx(
        title,
        args.sections as unknown[],
        userId,
        db,
        {
          landscape,
          numberSections,
          projectId: projectId ?? null,
          orgId: options.orgId ?? null,
        },
      );
      registerGeneratedDocument(
        tc,
        result as Record<string, unknown>,
        previewFilename,
        "docx",
      );
    } else if (tc.function.name === "generate_excel") {
      const title = args.title as string;
      devLog(`[generate_excel] title="${title}"`);
      const previewFilename = safeGeneratedFilename(title, "xlsx");
      write(
        `data: ${JSON.stringify({ type: "doc_created_start", filename: previewFilename })}\n\n`,
      );
      const result = await generateExcel(
        title,
        args.sheets as unknown[],
        userId,
        db,
        { projectId: projectId ?? null, orgId: options.orgId ?? null },
      );
      registerGeneratedDocument(
        tc,
        result as Record<string, unknown>,
        previewFilename,
        "xlsx",
      );
    } else if (tc.function.name === "generate_image") {
      const title = typeof args.title === "string" ? args.title : "image";
      devLog(`[generate_image] title="${title}"`);
      const previewFilename = safeGeneratedFilename(title, "png");
      write(
        `data: ${JSON.stringify({ type: "doc_created_start", filename: previewFilename })}\n\n`,
      );
      const result = await generateImage(
        title,
        typeof args.prompt === "string" ? args.prompt : "",
        userId,
        db,
        {
          size: args.size,
          negativePrompt:
            typeof args.negative_prompt === "string" ? args.negative_prompt : undefined,
          projectId: projectId ?? null,
          orgId: options.orgId ?? null,
          signal: options.signal,
        },
      );
      const generatedType =
        typeof (result as { filename?: unknown }).filename === "string" &&
        (result as { filename: string }).filename.toLowerCase().endsWith(".jpg")
          ? "jpg"
          : "png";
      registerGeneratedDocument(
        tc,
        result as Record<string, unknown>,
        previewFilename,
        generatedType,
      );
    } else if (tc.function.name === "generate_ppt") {
      const title = args.title as string;
      devLog(`[generate_ppt] title="${title}"`);
      const previewFilename = safeGeneratedFilename(title, "pptx");
      write(
        `data: ${JSON.stringify({ type: "doc_created_start", filename: previewFilename })}\n\n`,
      );
      const result = await generatePpt(
        title,
        args.slides as unknown[],
        userId,
        db,
        { projectId: projectId ?? null, orgId: options.orgId ?? null },
      );
      registerGeneratedDocument(
        tc,
        result as Record<string, unknown>,
        previewFilename,
        "pptx",
      );
    } else if (tc.function.name === OUTLOOK_DRAFT_TOOL_NAME) {
      const stage = args.stage === true;
      write(
        `data: ${JSON.stringify({ type: "outlook_draft_start", stage })}\n\n`,
      );
      const to = asStringList(args.to);
      const cc = asStringList(args.cc);
      const bcc = asStringList(args.bcc);
      const subject =
        typeof args.subject === "string" ? args.subject.trim() : "";
      const htmlBody =
        typeof args.html_body === "string" ? args.html_body : "";
      const attachmentIds = asStringList(args.attachment_doc_ids);
      const replyDocId =
        typeof args.reply_to_doc_id === "string" ? args.reply_to_doc_id : null;
      const explicitMessageId = normalizeInternetMessageId(
        typeof args.in_reply_to_internet_message_id === "string"
          ? args.in_reply_to_internet_message_id
          : null,
      );
      const filedMessageId = replyDocId
        ? await loadFiledInternetMessageId(replyDocId, docStore, docIndex, db)
        : null;
      const inReplyTo = explicitMessageId ?? filedMessageId;
      if (!stage) {
        const attachmentNames: string[] = [];
        const attachmentDocumentIds: string[] = [];
        let previewAttachmentError: string | null = null;
        for (const rawId of attachmentIds) {
          const filename = outlookAttachmentName(rawId, docStore, docIndex);
          if (!filename) {
            previewAttachmentError =
              "One of the attached documents is not available.";
            break;
          }
          attachmentNames.push(filename);
          const documentId = outlookDocumentId(rawId, docStore, docIndex);
          if (documentId) attachmentDocumentIds.push(documentId);
        }
        if (previewAttachmentError) {
          write(
            `data: ${JSON.stringify({
              type: "error",
              message: previewAttachmentError,
              safe_to_display: true,
            })}\n\n`,
          );
          toolResults.push({
            role: "tool",
            tool_call_id: tc.id,
            content: JSON.stringify({
              ok: false,
              error: previewAttachmentError,
            }),
          });
        } else {
          const event: OutlookDraftPreviewEvent = {
            type: "outlook_draft_preview",
            subject,
            to,
            cc: cc.length > 0 ? cc : undefined,
            bcc: bcc.length > 0 ? bcc : undefined,
            html_body: outlookInnerHtmlFromDraftBody(htmlBody),
            attachment_names: attachmentNames,
            attachment_document_ids:
              attachmentDocumentIds.length === attachmentNames.length
                ? attachmentDocumentIds
                : undefined,
            in_reply_to_internet_message_id: inReplyTo ?? undefined,
          };
          outlookEvents.push(event);
          write(`data: ${JSON.stringify(event)}\n\n`);
          toolResults.push({
            role: "tool",
            tool_call_id: tc.id,
            content: JSON.stringify({
              ok: true,
              preview: true,
              subject,
              to,
              attachment_names: attachmentNames,
              next_required_action:
                "A draft email card is shown. Do not repeat the email in prose. Do not call this tool again just to stage it, and do not rewrite it. If the user asks to stage it, tell them to use Stage in Outlook on the card.",
            }),
          });
        }
      } else if (!microsoftOAuthEnabled()) {
        const event: OutlookAuthRequiredEvent = {
          type: "outlook_auth_required",
        };
        outlookEvents.push(event);
        write(`data: ${JSON.stringify(event)}\n\n`);
        toolResults.push({
          role: "tool",
          tool_call_id: tc.id,
          content: JSON.stringify({
            ok: false,
            error: "outlook_auth_required",
            next_required_action:
              "Ask the user to connect Microsoft from Settings before staging the draft.",
          }),
        });
      } else {
        const attachments: {
          filename: string;
          contentType: string;
          bytes: Buffer;
        }[] = [];
        let attachmentError: string | null = null;
        for (const rawId of attachmentIds) {
          const loaded = await loadOutlookAttachment(
            rawId,
            docStore,
            docIndex,
            db,
          );
          if (!loaded) {
            attachmentError = "One of the attached documents is not available.";
            break;
          }
          attachments.push(loaded);
        }
        if (attachmentError) {
          write(
            `data: ${JSON.stringify({
              type: "error",
              message: attachmentError,
              safe_to_display: true,
            })}\n\n`,
          );
          toolResults.push({
            role: "tool",
            tool_call_id: tc.id,
            content: JSON.stringify({ ok: false, error: attachmentError }),
          });
        } else {
          const result = await createOutlookDraft(db, userId, {
            to,
            cc,
            bcc,
            subject,
            htmlBody,
            attachments,
            inReplyToInternetMessageId: inReplyTo,
          });
          if (result.kind === "outlook_auth_required") {
            const event: OutlookAuthRequiredEvent = {
              type: "outlook_auth_required",
            };
            outlookEvents.push(event);
            write(`data: ${JSON.stringify(event)}\n\n`);
            toolResults.push({
              role: "tool",
              tool_call_id: tc.id,
              content: JSON.stringify({
                ok: false,
                error: "outlook_auth_required",
                next_required_action:
                  "Ask the user to connect Microsoft. Do not claim the draft was created.",
              }),
            });
          } else if (result.kind === "outlook_draft_created") {
            const event: OutlookDraftCreatedEvent = {
              type: "outlook_draft_created",
              web_link: result.webLink,
              subject: result.subject,
              to: result.to,
              cc: cc.length > 0 ? cc : undefined,
              html_body: outlookInnerHtmlFromDraftBody(htmlBody),
              attachment_names: result.attachmentNames,
              threaded: result.threaded,
              thread_status: result.threadStatus,
            };
            outlookEvents.push(event);
            write(`data: ${JSON.stringify(event)}\n\n`);
            toolResults.push({
              role: "tool",
              tool_call_id: tc.id,
              content: JSON.stringify({
                ok: true,
                subject: result.subject,
                to: result.to,
                attachment_names: result.attachmentNames,
                threaded: result.threaded,
                thread_status: result.threadStatus,
                next_required_action:
                  "Do not paste the Outlook URL in prose. The draft card shows See draft in Outlook. Never say it was sent.",
              }),
            });
          } else {
            write(
              `data: ${JSON.stringify({
                type: "error",
                message: result.message,
                safe_to_display: true,
              })}\n\n`,
            );
            toolResults.push({
              role: "tool",
              tool_call_id: tc.id,
              content: JSON.stringify({ ok: false, error: result.message }),
            });
          }
        }
      }
    }
  }

  if (shouldGroupFindInCase && groupedFindInCaseEvents.length > 0) {
    // Moves the summary after the batch's other CourtListener events.
    const summary = summarizeGroupedFindInCase();
    write(`data: ${JSON.stringify(summary)}\n\n`);
  }

  addApprovalItems(askInputsEvents, approvalItems);

  return Object.assign(results, {
    planEvents,
    auLegislationEvents,
    auEnergyEvents,
    auVicLegislationEvents,
    auCaseLawEvents,
    legislationCitationEvents,
    outlookEvents,
    docsFinalized,
  });
}
