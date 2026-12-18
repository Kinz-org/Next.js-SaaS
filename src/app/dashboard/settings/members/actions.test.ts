import { describe, it, expect, vi, beforeEach, type Mock } from "vitest";

// docs/IMPROVEMENTS.md item 20: removeMemberAction checked that the target
// membership belonged to the active org and was not the OWNER, but never
// checked the CALLER's role. Any member - a VIEWER included - could post the
// form and remove any non-owner member. inviteMemberAction already required
// "members:invite"; removal now requires "members:remove" (ADMIN via
// "members:*", OWNER via "*"). The real RBAC policy is used, not a mock.

const membershipFindUniqueMock: Mock = vi.fn();
const membershipDeleteMock: Mock = vi.fn();
vi.mock("@/lib/prisma", () => ({
  prisma: {
    membership: {
      findUnique: (...a: unknown[]) => membershipFindUniqueMock(...a),
      delete: (...a: unknown[]) => membershipDeleteMock(...a),
    },
  },
}));

const requireUserMock: Mock = vi.fn();
vi.mock("@/lib/auth/session", () => ({
  requireUser: () => requireUserMock(),
}));

const requireActiveOrgIdMock: Mock = vi.fn();
vi.mock("@/lib/auth/org-context", () => ({
  requireActiveOrgId: () => requireActiveOrgIdMock(),
}));

const auditMock: Mock = vi.fn().mockResolvedValue(undefined);
vi.mock("@/lib/audit/logger", () => ({
  audit: (...a: unknown[]) => auditMock(...a),
}));

vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

const { removeMemberAction } = await import("./actions");

type Role = "OWNER" | "ADMIN" | "MEMBER" | "VIEWER";

const TARGET = { id: "m-target", userId: "user-2", organizationId: "org-1", role: "MEMBER" };

/** Route findUnique by query shape: by id → the target, by userId_organizationId → the caller. */
function seed(callerRole: Role | null, target: Record<string, unknown> | null = TARGET) {
  membershipFindUniqueMock.mockImplementation(
    async ({ where }: { where: { id?: string; userId_organizationId?: unknown } }) => {
      if (where.id !== undefined) return target;
      if (where.userId_organizationId !== undefined) {
        return callerRole
          ? { id: "m-caller", userId: "user-1", organizationId: "org-1", role: callerRole }
          : null;
      }
      return null;
    }
  );
}

function form(id = TARGET.id): FormData {
  const fd = new FormData();
  fd.set("id", id);
  return fd;
}

beforeEach(() => {
  vi.clearAllMocks();
  auditMock.mockResolvedValue(undefined);
  membershipDeleteMock.mockResolvedValue(undefined);
  requireUserMock.mockResolvedValue({ user: { id: "user-1" } });
  requireActiveOrgIdMock.mockResolvedValue("org-1");
});

describe("removeMemberAction caller permission", () => {
  it.each<Role>(["VIEWER", "MEMBER"])("refuses a %s and deletes nothing", async (role) => {
    seed(role);
    await expect(removeMemberAction(form())).rejects.toThrow(/permission/i);
    expect(membershipDeleteMock).not.toHaveBeenCalled();
    expect(auditMock).not.toHaveBeenCalled();
  });

  it("refuses a caller with no membership in the active org", async () => {
    seed(null);
    await expect(removeMemberAction(form())).rejects.toThrow(/permission/i);
    expect(membershipDeleteMock).not.toHaveBeenCalled();
  });

  it("looks the caller up in the ACTIVE org, by their own user id", async () => {
    seed("ADMIN");
    await removeMemberAction(form());
    expect(membershipFindUniqueMock).toHaveBeenCalledWith({
      where: { userId_organizationId: { userId: "user-1", organizationId: "org-1" } },
    });
  });

  it.each<Role>(["ADMIN", "OWNER"])("lets an %s remove a member and audits it", async (role) => {
    seed(role);
    await removeMemberAction(form());
    expect(membershipDeleteMock).toHaveBeenCalledWith({ where: { id: TARGET.id } });
    expect(auditMock).toHaveBeenCalledWith(
      expect.objectContaining({ action: "DELETE", resourceType: "membership", resourceId: TARGET.id })
    );
  });
});

describe("removeMemberAction target guards (unchanged)", () => {
  it("still refuses to remove the OWNER, even for an ADMIN", async () => {
    seed("ADMIN", { ...TARGET, role: "OWNER" });
    await expect(removeMemberAction(form())).rejects.toThrow(/owner/i);
    expect(membershipDeleteMock).not.toHaveBeenCalled();
  });

  it("still refuses a membership from another org", async () => {
    seed("OWNER", { ...TARGET, organizationId: "org-other" });
    await expect(removeMemberAction(form())).rejects.toThrow(/not found/i);
    expect(membershipDeleteMock).not.toHaveBeenCalled();
  });
});
