async function secure(req: Request) {
  const gate = await guard(req);
  if (gate instanceof Response) return gate;
  return gate;
}

// Structured output with Output.object / Output.array.
//   { kind: "object" | "array", prompt, model? }
import { Output, generateText, streamText } from "ai";
import { z } from "zod";
import { resolveModelAny as resolveModel } from "@/lib/models";

import { guard, capabilitySubject } from "@/lib/guard";
import { publicFailure } from "@/lib/errors";
import { enforceRateLimit } from "@/lib/rate-limit";
export const maxDuration = 30;

const recipeSchema = z.object({
  name: z.string().describe("Name of the dish"),
  ingredients: z.array(z.string()).describe("Ingredients with quantities"),
  steps: z.array(z.string()).describe("Ordered preparation steps"),
  servings: z.number().int().positive(),
});

// A bounded body instead of `await req.json()` into a model call: an unbounded
// prompt is both a cost and a prompt-injection surface.
const bodySchema = z.object({
  prompt: z.string().max(20_000).optional(),
  kind: z.enum(["object", "array"]).optional(),
  stream: z.boolean().optional(),
  model: z.string().max(200).optional(),
});

export async function POST(req: Request) {
  const denied = await secure(req);
  if (denied instanceof Response) return denied;
  const limited = enforceRateLimit(capabilitySubject(denied), "structured", 20, 60_000);
  if (limited) return limited;

  const parsed = bodySchema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    return Response.json(
      { error: { code: "bad_request", message: "Invalid request body." } },
      { status: 400 },
    );
  }
  const { prompt, kind = "object", stream: asStream = false, model: modelId } = parsed.data;

  const model = await resolveModel(modelId);
  const output =
    kind === "array"
      ? Output.array({ element: z.object({ step: z.string() }) })
      : Output.object({ schema: recipeSchema });

  if (asStream) {
    const result = streamText({
      model,
      output,
      prompt: String(prompt ?? "A simple pasta recipe"),
      onError({ error }) {
        console.error("structured stream error:", error);
      },
    });
    return result.toTextStreamResponse();
  }

  const promptText = String(prompt ?? "A simple pasta recipe");
  try {
    let result;
    try {
      result = await generateText({ model, output, prompt: promptText });
    } catch (e) {
      // Some providers validate the JSON against the schema server-side and
      // reject a generation that misses a field; one stricter retry fixes it.
      const msg = e instanceof Error ? e.message : "";
      if (!/json_validate_failed|does not match the expected schema/.test(msg)) throw e;
      result = await generateText({
        model,
        output,
        prompt: `${promptText}\n\nReturn every property the schema requires.`,
      });
    }

    return Response.json({
      output: result.output,
      usage: result.usage,
      finishReason: result.finishReason,
    });
  } catch (e) {
    // Provider text stays in the log; the caller gets the fallback and a ref.
    const failure = publicFailure(e, "Structured generation failed.");
    return Response.json({ error: { code: "upstream_error", ...failure } }, { status: 502 });
  }
}
