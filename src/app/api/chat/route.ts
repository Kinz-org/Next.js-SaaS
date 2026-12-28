import { NextRequest, NextResponse } from "next/server";
import { streamText, type ModelMessage } from "ai";
import { requireUser } from "@/lib/auth/session";
import { getActiveOrgId, getOrgMembership } from "@/lib/auth/org-context";
import { prisma } from "@/lib/prisma";
import { resolveModel } from "@/lib/ai/llm";
import { checkBudget, recordTokenUsage } from "@/lib/ai/cost";
import { enforceChatRateLimit } from "@/lib/rate-limit";
import { audit } from "@/lib/audit/logger";
import { AppError, toAppError } from "@/lib/errors";
import { z } from "zod";

/**
 * Chat API - streaming endpoint compatible with @ai-sdk/react useChat().
 *
 * The useChat() hook sends:
 *   POST /api/chat
 *   { messages: [{role, content, id}], agentId, conversationId? }
 *
 * We take the LAST user message as the current input, save it to the DB,
 * build conversation history, stream the LLM response, and meter usage.
 */

const chatRequestSchema = z.object({
  messages: z.array(
    z.object({
      role: z.enum(["user", "assistant", "system", "tool"]),
      content: z.string(),
      id: z.string().optional(),
    })
  ).min(1, "At least one message is required"),
  agentId: z.string().uuid(),
  conversationId: z.string().uuid().optional(),
});

export async function POST(req: NextRequest) {
  try {
    const session = await requireUser();
    const orgId = await getActiveOrgId();
    if (!orgId) throw new AppError("NO_ACTIVE_ORG");

    // The active-org cookie is only a selector: it is set by /api/org/switch
    // after a membership check, but it lives for a year and is never cleared
    // when a member is removed or suspended. Re-check ACTIVE membership on
    // every request, before anything is written or spent against the org.
    const membership = await getOrgMembership(session.user.id, orgId);
    if (!membership) {
      throw new AppError("FORBIDDEN", "You are not a member of this organization");
    }

    // 0. Rate limit - throws AppError("RATE_LIMITED") → HTTP 429.
    //
    // Deliberately the first thing after the org is known, ahead of body
    // parsing and every query below: checkBudget() (step 5) caps monthly
    // spend, but without a rate cap a runaway client burns that whole budget
    // in minutes. Cheapest possible rejection - one atomic counter write.
    await enforceChatRateLimit(orgId);

    const body = await req.json();
    const input = chatRequestSchema.parse(body);

    // Extract the latest user message
    const lastUserMsg = [...input.messages].reverse().find((m) => m.role === "user");
    if (!lastUserMsg) {
      throw new AppError("VALIDATION", "No user message found");
    }
    const userMessageText = lastUserMsg.content;

    // 1. Fetch the agent + verify it belongs to this org
    const agent = await prisma.agent.findFirst({
      where: { id: input.agentId, organizationId: orgId, status: "ACTIVE" },
      include: { modelConfig: true },
    });
    if (!agent) throw new AppError("NOT_FOUND", "Agent not found");
    if (!agent.modelConfig) throw new AppError("INTERNAL", "Agent has no model config");

    // 2. Resolve or create the conversation
    let conversation = input.conversationId
      ? await prisma.conversation.findFirst({
          // Scoped to the caller, as /dashboard/chat does: another member's
          // conversation id must not let you append to (and read back through
          // the model) their history. An unknown id starts a new conversation.
          where: { id: input.conversationId, organizationId: orgId, userId: session.user.id },
        })
      : null;

    if (!conversation) {
      conversation = await prisma.conversation.create({
        data: {
          organizationId: orgId,
          agentId: agent.id,
          userId: session.user.id,
          title: userMessageText.slice(0, 80),
        },
      });
    }

    // 3. Save the user's message
    await prisma.message.create({
      data: {
        conversationId: conversation.id,
        role: "USER",
        content: userMessageText,
      },
    });

    // 4. Build conversation history (last 20 messages, excluding the one we just saved)
    const history = await prisma.message.findMany({
      where: {
        conversationId: conversation.id,
        role: { in: ["USER", "ASSISTANT", "SYSTEM"] },
      },
      orderBy: { createdAt: "asc" },
      take: 20,
    });
    const messages: ModelMessage[] = history.map((m) => {
      const role = m.role.toLowerCase();
      if (role === "user") return { role: "user" as const, content: m.content };
      if (role === "system") return { role: "system" as const, content: m.content };
      return { role: "assistant" as const, content: m.content };
    });

    // 5. Budget check - throws if org exceeded quota
    await checkBudget(orgId);

    // 6. Resolve the LLM model
    const providerName = agent.modelConfig.provider as "google" | "openai" | "anthropic" | "groq";
    const envKeyName = { google: "GOOGLE_GENERATIVE_AI_API_KEY", openai: "OPENAI_API_KEY", anthropic: "ANTHROPIC_API_KEY", groq: "GROQ_API_KEY" }[providerName];
    if (!process.env[envKeyName]) {
      throw new AppError(
        "INTERNAL",
        `Provider ${providerName} API key not set. Add ${envKeyName} to .env.local`
      );
    }

    const model = resolveModel(providerName, agent.modelConfig.modelName);
    if (!model) {
      throw new AppError(
        "INTERNAL",
        `Could not resolve model ${agent.modelConfig.modelName} for provider ${providerName}.`
      );
    }

    console.warn(`[CHAT] Provider: ${providerName} | Model: ${agent.modelConfig.modelName} | Agent: ${agent.name}`);

    // 7. Stream the response
    const conversationId = conversation.id;
    const agentModelConfig = agent.modelConfig;
    const userId = session.user.id;

    const result = streamText({
      model,
      messages,
      system: agent.systemPrompt ?? undefined,
      temperature: agent.temperature,
      maxOutputTokens: agent.maxTokens,
      onError: ({ error }) => {
        // This captures errors that happen DURING streaming (e.g. provider
        // returns an error mid-stream, rate limit, invalid API key, etc.)
        console.error("[CHAT STREAM ERROR]", error);
      },
      onFinish: async ({ text: fullText, usage }) => {
        try {
          const inputTokens = usage?.inputTokens ?? 0;
          const outputTokens = usage?.outputTokens ?? 0;

          const costUsd =
            (inputTokens / 1000) * agentModelConfig.inputCostPer1K +
            (outputTokens / 1000) * agentModelConfig.outputCostPer1K;

          await recordTokenUsage({
            organizationId: orgId,
            userId,
            conversationId,
            modelConfigId: agentModelConfig.id,
            inputTokens,
            outputTokens,
            costUsd,
          });

          await prisma.message.create({
            data: {
              conversationId,
              role: "ASSISTANT",
              content: fullText,
              modelConfigId: agentModelConfig.id,
              tokenCount: inputTokens + outputTokens,
            },
          });

          await prisma.conversation.update({
            where: { id: conversationId },
            data: {
              tokenCount: { increment: inputTokens + outputTokens },
              estimatedCostUsd: { increment: costUsd },
            },
          });
        } catch (err) {
          console.error("[CHAT METERING FAILED]", err);
        }
      },
    });

    // 8. Audit log
    await audit({
      organizationId: orgId,
      userId: session.user.id,
      action: "CREATE",
      resourceType: "message",
      resourceId: conversation.id,
      metadata: { agentId: agent.id, conversationId: conversation.id },
    });

    // 9. Return the stream to the client.
    //
    // `ai` v7 dropped `toDataStreamResponse()` (the old `x-vercel-ai-data-stream`
    // protocol) in favor of `toUIMessageStreamResponse()`, a new SSE-based wire
    // format that only `@ai-sdk/react` v2+'s useChat() understands. This app is
    // still on `@ai-sdk/react` ^1.0.0 (its useChat() predates that rewrite -
    // see chat-interface.tsx, which uses the old input/handleSubmit/isLoading
    // API), so `toTextStreamResponse()` - a plain incremental text/plain stream
    // - is the response shape that actually matches `streamProtocol: "text"`
    // on the client. Bumping to the new protocol would require migrating
    // chat-interface.tsx to the v2 useChat() API too; out of scope here.
    return result.toTextStreamResponse();
  } catch (err) {
    const error = toAppError(err);
    return NextResponse.json(error.toJSON(), { status: error.statusCode });
  }
}
