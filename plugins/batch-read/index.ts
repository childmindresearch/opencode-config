import type { Plugin } from "@opencode/plugin";
import type { ToolContext } from "@opencode/plugin/promise/tool";

type BatchReadInput = { files: string[]; question: string };
type SourceExcerpt = { path: string; excerpt: string };
type ModelRef = { providerID: string; id: string };

const toolName = "batch_read";
const worker = "batch-read-worker";
const builtIns = new Set([
  "build",
  "plan",
  "general",
  "explore",
  "title",
  "summary",
  "compaction",
]);
const noTools = [{ action: "*", resource: "*", effect: "deny" as const }];

const sameModel = (actual: ModelRef | undefined, expected: ModelRef): boolean =>
  actual?.providerID === expected.providerID && actual.id === expected.id;

function isModelRef(value: unknown): value is ModelRef {
  return (
    typeof value === "object" &&
    value !== null &&
    "providerID" in value &&
    typeof value.providerID === "string" &&
    "id" in value &&
    typeof value.id === "string"
  );
}

function isBatchReadInput(value: unknown): value is BatchReadInput {
  return (
    typeof value === "object" &&
    value !== null &&
    "question" in value &&
    typeof value.question === "string" &&
    value.question.trim().length > 0 &&
    "files" in value &&
    Array.isArray(value.files) &&
    value.files.length >= 1 &&
    value.files.length <= 20 &&
    value.files.every(
      (path: unknown) => typeof path === "string" && path.trim().length > 0,
    )
  );
}

function isEligible(
  agent: string,
  actualModel: ModelRef,
  workerModel: ModelRef,
): boolean {
  return (
    agent !== worker &&
    !builtIns.has(agent) &&
    !sameModel(actualModel, workerModel)
  );
}

async function authorizeCaller(
  ctx: Plugin.Context,
  call: ToolContext,
  workerModel: ModelRef,
): Promise<void> {
  const messages = await ctx.session.context({ sessionID: call.sessionID });
  const request = messages.find(
    (message) => message.id === call.messageID && message.type === "assistant",
  );
  if (
    request?.type !== "assistant" ||
    !isEligible(call.agent, request.model, workerModel)
  ) {
    throw new Error(
      "batch_read is only available to custom agents above the lowest model tier",
    );
  }
}

async function readSources(
  ctx: Plugin.Context,
  call: ToolContext,
  files: string[],
): Promise<SourceExcerpt[]> {
  const read = (await ctx.tool.list()).find((tool) => tool.id === "read");
  if (!read) throw new Error("batch_read requires the native read tool");

  const sources: SourceExcerpt[] = [];
  for (const path of new Set(files)) {
    // Use the caller's tool context so native path and permission checks still apply.
    const { content, output } = await read.execute({ path }, call);
    const result: unknown = output;
    if (
      typeof result !== "object" ||
      result === null ||
      !("type" in result) ||
      result.type !== "file" ||
      typeof content !== "string"
    ) {
      throw new Error(`batch_read requires a text file: ${path}`);
    }
    sources.push({ path, excerpt: content });
  }
  return sources;
}

async function promptWorker(
  ctx: Plugin.Context,
  sessionID: string,
  question: string,
  sources: SourceExcerpt[],
) {
  await ctx.session.prompt({
    sessionID,
    text: JSON.stringify({ question, sources }),
  });
  await ctx.session.wait({ sessionID });
  return ctx.session.context({ sessionID });
}

function workerAnswer(
  replies: Awaited<ReturnType<typeof promptWorker>>,
  workerModel: ModelRef,
): string {
  const reply = replies.findLast((message) => message.type === "assistant");
  if (
    reply?.error ||
    reply?.finish !== "stop" ||
    !sameModel(reply.model, workerModel) ||
    reply.agent !== worker
  ) {
    throw new Error(
      `batch_read worker failed: ${reply?.error?.message ?? "no completed answer"}`,
    );
  }
  const answer = reply.content
    .filter((part) => part.type === "text")
    .map((part) => part.text)
    .join("\n")
    .trim();
  if (!answer) throw new Error("batch_read worker returned an empty answer");
  return answer;
}

async function askWorker(
  ctx: Plugin.Context,
  call: ToolContext,
  workerModel: ModelRef,
  question: string,
  sources: SourceExcerpt[],
): Promise<string> {
  call.signal.throwIfAborted();
  const child = await ctx.session.create({
    parentID: call.sessionID,
    title: "Batch read",
    agent: worker,
    model: workerModel,
    permissions: noTools,
  });
  const sessionID = child.id;
  let onAbort: (() => void) | undefined;
  try {
    call.signal.throwIfAborted();
    const aborted = new Promise<never>((_, reject) => {
      onAbort = () => reject(call.signal.reason);
      call.signal.addEventListener("abort", onAbort, { once: true });
    });
    const replies = await Promise.race([
      promptWorker(ctx, sessionID, question, sources),
      aborted,
    ]);
    return workerAnswer(replies, workerModel);
  } finally {
    if (onAbort) call.signal.removeEventListener("abort", onAbort);
    await ctx.session.remove({ sessionID });
  }
}

async function executeBatchRead(
  ctx: Plugin.Context,
  workerModel: ModelRef,
  input: unknown,
  call: ToolContext,
): Promise<{ content: string }> {
  if (!isBatchReadInput(input)) {
    throw new Error(
      "batch_read requires 1–20 non-blank file paths and a non-blank question",
    );
  }
  const { files, question } = input;
  await authorizeCaller(ctx, call, workerModel);
  const sources = await readSources(ctx, call, files);
  const content = await askWorker(ctx, call, workerModel, question, sources);
  return { content };
}

const plugin: Plugin.Plugin = {
  id: "batch-read",
  /** Registers the tool and filters it from ineligible model requests. */
  async setup(ctx: Plugin.Context): Promise<void> {
    const workerModel: unknown = ctx.options.model;
    if (!isModelRef(workerModel)) {
      throw new Error("batch_read requires the configured lowest-tier model");
    }

    await ctx.session.hook("context", (event) => {
      if (!isEligible(event.agent, event.model, workerModel)) {
        delete event.tools[toolName];
      }
    });

    await ctx.tool.transform((editor) => {
      editor.add({
        name: toolName,
        description:
          "Ask a read-only worker a focused question about a list of text files. Prefer this over many reads for information gathering. Returns its answer, not the raw files. Uses the same path permissions and first-page limits as read.",
        options: { codemode: false, permission: "read" },
        input: {
          type: "object",
          properties: {
            files: {
              type: "array",
              items: { type: "string", minLength: 1 },
              minItems: 1,
              maxItems: 20,
            },
            question: { type: "string", minLength: 1 },
          },
          required: ["files", "question"],
          additionalProperties: false,
        },
        execute: (input: unknown, call: ToolContext) =>
          executeBatchRead(ctx, workerModel, input, call),
      });
    });
  },
};

export default plugin;
