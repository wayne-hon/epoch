import type { CompletionRequest, StreamFn, Usage } from "../types";

export interface CompleteTextResult {
  text: string;
  usage?: Usage;
  stopReason: string;
}

/** Runs a text-only completion through a `StreamFn`. Used for summarization. */
export async function completeText(
  streamFn: StreamFn,
  request: CompletionRequest,
): Promise<CompleteTextResult> {
  let text = "";
  let usage: Usage | undefined;
  let stopReason = "stop";
  let error: string | undefined;

  for await (const event of streamFn({ ...request, tools: [] })) {
    switch (event.type) {
      case "text_delta":
        text += event.delta;
        break;
      case "done":
        stopReason = event.stopReason;
        if (event.usage) {
          usage = {
            input: event.usage.input ?? 0,
            output: event.usage.output ?? 0,
            totalTokens:
              event.usage.totalTokens ?? (event.usage.input ?? 0) + (event.usage.output ?? 0),
          };
        }
        break;
      case "error":
        error = event.message;
        break;
    }
  }

  if (error) throw new Error(error);
  return { text, usage, stopReason };
}
