async function secure(req: Request) {
  const gate = await guard(req);
  if (gate instanceof Response) return gate;
  return gate;
}

// Core text + tool-calling: non-streaming and streaming.
import {
  convertToModelMessages,
  createUIMessageStreamResponse,
  generateText,
  streamText,
  type UIMessage,
} from "ai";
import { resolveModelAny as resolveModel } from "@/lib/models";
import { scopedToolset } from "@/lib/tool-registry";
import { enforceCapabilities, withToolTimeouts } from "@/lib/tool-policy";
import { capabilitySubject, guard } from "@/lib/guard";
import { enforceRateLimit } from "@/lib/rate-limit";
import { principalForSession, roleOf } from "@/lib/rbac";
export const maxDuration = 30;

// POST /api/generate
//   { prompt, model? }                  -> { text, usage, finishReason, steps }
//   { messages: UIMessage[], model? }   -> same
export async function POST(req: Request) {
  const denied = await secure(req);
  if (denied instanceof Response) return denied;
  const limited = enforceRateLimit(capabilitySubject(denied), "generate", 20, 60_000);
  if (limited) return limited;

  const body = await req.json();
  const model = await resolveModel(body.model);

  // Tool policy is the caller's, not the module default: the raw builtin tool
  // surface here let any signed-in viewer reach admin-class tools (`runCode`)
  // by asking for `stream: true`, bypassing /api/chat and /api/agent.
  const principal = principalForSession(denied);
  const role = roleOf(denied);
  const unified = await scopedToolset("generate", principal, role);
  const tools = withToolTimeouts(
    enforceCapabilities(unified.tools, unified.catalog, { subject: capabilitySubject(denied), role }),
  );

  const messages = body.messages
    ? await convertToModelMessages(
        (body.messages as UIMessage[]).filter((m) => m.role !== "system"),
      )
    : [{ role: "user" as const, content: String(body.prompt ?? "") }];

  if (body.stream) {
    const result = streamText({
      model,
      tools,
      messages,
      onError({ error }) {
        console.error("generate stream error:", error);
      },
    });
    return createUIMessageStreamResponse({
      stream: result.toUIMessageStream(),
    });
  }

  const result = await generateText({
    model,
    tools,
    messages,
  });

  return Response.json({
    text: result.text,
    toolCalls: result.toolCalls,
    toolResults: result.toolResults,
    steps: result.steps.length,
    usage: result.usage,
    finishReason: result.finishReason,
  });
}
