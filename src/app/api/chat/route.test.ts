import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from "vitest";
import { NextRequest } from "next/server";

// docs/IMPROVEMENTS.md item 23: POST /api/chat trusted the `active-org-id`
// cookie without re-checking membership, so a removed or suspended member kept
// chatting against the org (its agents, budget and audit log), and it resolved
// `conversationId` by org only, so any member could append to another member's
// conversation and have its history replayed to the model.
const requireUserMock: Mock = vi.fn();
const getActiveOrgIdMock: Mock = vi.fn();
const getOrgMembershipMock: Mock = vi.fn();
vi.mock("@/lib/auth/session", () => ({
  requireUser: (...a: unknown[]) => requireUserMock(...a),
}));
vi.mock("@/lib/auth/org-context", () => ({
  getActiveOrgId: (...a: unknown[]) => getActiveOrgIdMock(...a),
  getOrgMembership: (...a: unknown[]) => getOrgMembershipMock(...a),
}));

const agentFindFirstMock: Mock = vi.fn();
const conversationFindFirstMock: Mock = vi.fn();
const conversationCreateMock: Mock = vi.fn();
const messageCreateMock: Mock = vi.fn();
const messageFindManyMock: Mock = vi.fn();
vi.mock("@/lib/prisma", () => ({
  prisma: {
    agent: { findFirst: (...a: unknown[]) => agentFindFirstMock(...a) },
    conversation: {
      findFirst: (...a: unknown[]) => conversationFindFirstMock(...a),
      create: (...a: unknown[]) => conversationCreateMock(...a),
      update: vi.fn(),
    },
    message: {
      create: (...a: unknown[]) => messageCreateMock(...a),
      findMany: (...a: unknown[]) => messageFindManyMock(...a),
    },
  },
}));

const enforceChatRateLimitMock: Mock = vi.fn();
vi.mock("@/lib/rate-limit", () => ({
  enforceChatRateLimit: (...a: unknown[]) => enforceChatRateLimitMock(...a),
}));
const checkBudgetMock: Mock = vi.fn();
vi.mock("@/lib/ai/cost", () => ({
  checkBudget: (...a: unknown[]) => checkBudgetMock(...a),
  recordTokenUsage: vi.fn(),
}));
const auditMock: Mock = vi.fn();
vi.mock("@/lib/audit/logger", () => ({
  audit: (...a: unknown[]) => auditMock(...a),
}));
vi.mock("@/lib/ai/llm", () => ({
  resolveModel: () => ({ id: "fake-model" }),
}));
const streamTextMock: Mock = vi.fn();
vi.mock("ai", () => ({
  streamText: (...a: unknown[]) => streamTextMock(...a),
}));

const { POST } = await import("@/app/api/chat/route");

const AGENT_ID = "11111111-1111-4111-8111-111111111111";
const CONVERSATION_ID = "22222222-2222-4222-8222-222222222222";

const post = (body: Record<string, unknown>) =>
  POST(
    new NextRequest("https://app.example.com/api/chat", {
      method: "POST",
      body: JSON.stringify(body),
      headers: { "content-type": "application/json" },
    }),
  );

const chatBody = (extra: Record<string, unknown> = {}) => ({
  messages: [{ role: "user", content: "hello" }],
  agentId: AGENT_ID,
  ...extra,
});

const ENV_KEY = "OPENAI_API_KEY";
let savedEnv: string | undefined;

beforeEach(() => {
  vi.clearAllMocks();
  savedEnv = process.env[ENV_KEY];
  process.env[ENV_KEY] = "test-placeholder";

  requireUserMock.mockResolvedValue({ user: { id: "user-1" } });
  getActiveOrgIdMock.mockResolvedValue("org-1");
  getOrgMembershipMock.mockResolvedValue({ id: "m-1", role: "MEMBER", status: "ACTIVE" });
  enforceChatRateLimitMock.mockResolvedValue(undefined);
  checkBudgetMock.mockResolvedValue(undefined);
  auditMock.mockResolvedValue(undefined);
  agentFindFirstMock.mockResolvedValue({
    id: AGENT_ID,
    name: "Agent",
    systemPrompt: null,
    temperature: 0.7,
    maxTokens: 256,
    modelConfig: { id: "mc-1", provider: "openai", modelName: "m", inputCostPer1K: 0, outputCostPer1K: 0 },
  });
  // Honour the where clause: only user-1's own conversation in org-1 exists.
  conversationFindFirstMock.mockImplementation(
    async ({ where }: { where: { id: string; organizationId: string; userId?: string } }) =>
      where.id === CONVERSATION_ID && where.organizationId === "org-1" && where.userId === "user-1"
        ? { id: CONVERSATION_ID, userId: "user-1" }
        : null,
  );
  conversationCreateMock.mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({
    id: "new-conversation",
    ...data,
  }));
  messageCreateMock.mockResolvedValue({});
  messageFindManyMock.mockResolvedValue([]);
  streamTextMock.mockReturnValue({ toTextStreamResponse: () => new Response("ok") });
});

afterEach(() => {
  if (savedEnv === undefined) delete process.env[ENV_KEY];
  else process.env[ENV_KEY] = savedEnv;
});

describe("POST /api/chat membership", () => {
  it("streams for an active member of the active org", async () => {
    const res = await post(chatBody());
    expect(res.status).toBe(200);
    expect(getOrgMembershipMock).toHaveBeenCalledWith("user-1", "org-1");
    expect(streamTextMock).toHaveBeenCalledTimes(1);
  });

  it("refuses a caller who is no longer an active member of the cookie's org", async () => {
    // getOrgMembership() returns null for a missing, SUSPENDED or INVITED membership.
    getOrgMembershipMock.mockResolvedValue(null);

    const res = await post(chatBody());

    expect(res.status).toBe(403);
    expect(enforceChatRateLimitMock).not.toHaveBeenCalled();
    expect(conversationCreateMock).not.toHaveBeenCalled();
    expect(messageCreateMock).not.toHaveBeenCalled();
    expect(checkBudgetMock).not.toHaveBeenCalled();
    expect(streamTextMock).not.toHaveBeenCalled();
  });
});

describe("POST /api/chat conversation scope", () => {
  it("continues the caller's own conversation", async () => {
    const res = await post(chatBody({ conversationId: CONVERSATION_ID }));
    expect(res.status).toBe(200);
    expect(conversationCreateMock).not.toHaveBeenCalled();
    expect(messageCreateMock.mock.calls[0]![0].data.conversationId).toBe(CONVERSATION_ID);
  });

  it("does not let another member of the org write into that conversation", async () => {
    requireUserMock.mockResolvedValue({ user: { id: "user-2" } });

    const res = await post(chatBody({ conversationId: CONVERSATION_ID }));

    expect(res.status).toBe(200);
    expect(conversationFindFirstMock.mock.calls[0]![0].where.userId).toBe("user-2");
    // A fresh conversation owned by user-2 is started instead.
    expect(conversationCreateMock).toHaveBeenCalledTimes(1);
    expect(conversationCreateMock.mock.calls[0]![0].data.userId).toBe("user-2");
    expect(messageCreateMock.mock.calls[0]![0].data.conversationId).toBe("new-conversation");
    expect(messageFindManyMock.mock.calls[0]![0].where.conversationId).toBe("new-conversation");
  });
});
