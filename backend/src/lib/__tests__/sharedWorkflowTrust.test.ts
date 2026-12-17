import { describe, expect, it } from "vitest";
import { SharedWorkflowTrust } from "../sharedWorkflowTrust";

describe("SharedWorkflowTrust", () => {
  it("treats only a private creator-authored workflow as the user's own instructions", () => {
    expect(
      SharedWorkflowTrust.isOwnInstructions({
        isCreator: true,
        creatorAuthored: true,
        visibility: "private",
      }),
    ).toBe(true);
    expect(
      SharedWorkflowTrust.isOwnInstructions({
        isCreator: true,
        creatorAuthored: true,
        visibility: "organization",
      }),
    ).toBe(false);
    expect(
      SharedWorkflowTrust.isOwnInstructions({
        isCreator: true,
        creatorAuthored: false,
        visibility: "private",
      }),
    ).toBe(false);
    expect(
      SharedWorkflowTrust.isOwnInstructions({
        isCreator: false,
        creatorAuthored: true,
        visibility: "private",
      }),
    ).toBe(false);
  });

  it("downgrades organization content for a colleague and keeps a private editor", () => {
    expect(
      SharedWorkflowTrust.contentRole({
        visibility: "organization",
        projectRole: "editor",
        isCreator: false,
        orgRole: "member",
      }),
    ).toBe("viewer");
    expect(
      SharedWorkflowTrust.contentRole({
        visibility: "private",
        projectRole: "editor",
        isCreator: false,
        orgRole: null,
      }),
    ).toBe("editor");
    expect(
      SharedWorkflowTrust.contentRole({
        visibility: "organization",
        projectRole: "viewer",
        isCreator: false,
        orgRole: "admin",
      }),
    ).toBe("viewer");
    expect(
      SharedWorkflowTrust.mayEditContent({
        isCreator: false,
        orgRole: "member",
        projectRole: "editor",
        workflow: { visibility: "organization" },
      }),
    ).toBe(false);
    expect(
      SharedWorkflowTrust.mayEditContent({
        isCreator: false,
        orgRole: "admin",
        projectRole: "editor",
        workflow: { visibility: "organization" },
      }),
    ).toBe(true);
  });

  it("forces connector approval without turning a required approval off", () => {
    expect(SharedWorkflowTrust.approvalRequired({}, false)).toBe(false);
    expect(SharedWorkflowTrust.approvalRequired({}, true)).toBe(true);
    expect(
      SharedWorkflowTrust.approvalRequired({ forceWriteApproval: true }, false),
    ).toBe(true);
    expect(
      SharedWorkflowTrust.approvalRequired({ forceWriteApproval: false }, true),
    ).toBe(true);
  });

  it("keeps the approval guard for a stored shared workflow and a missing event", () => {
    const own = (id: string) => id === "mine";
    expect(
      SharedWorkflowTrust.eventKeepsSharedGuard(
        { type: "workflow_applied", workflow_id: "mine", shared: false },
        own,
      ),
    ).toBe(false);
    expect(
      SharedWorkflowTrust.eventKeepsSharedGuard(
        { type: "workflow_applied", workflow_id: "theirs", shared: false },
        own,
      ),
    ).toBe(true);
    expect(
      SharedWorkflowTrust.eventKeepsSharedGuard(
        { type: "workflow_applied", shared: true },
        own,
      ),
    ).toBe(true);
    expect(
      SharedWorkflowTrust.eventKeepsSharedGuard(
        { type: "workflow_applied", workflow_id: "mine" },
        own,
      ),
    ).toBe(true);
    expect(
      SharedWorkflowTrust.eventKeepsSharedGuard({ type: "text" }, own),
    ).toBe(false);
  });

  it("trusts a blank create and not an import", () => {
    expect(SharedWorkflowTrust.creatorAuthoredOnCreate(null, null)).toBe(true);
    expect(SharedWorkflowTrust.creatorAuthoredOnCreate(undefined, undefined)).toBe(
      true,
    );
    expect(SharedWorkflowTrust.creatorAuthoredOnCreate("# Steps", null)).toBe(
      false,
    );
    expect(SharedWorkflowTrust.creatorAuthoredOnCreate(null, [])).toBe(false);
  });
});
