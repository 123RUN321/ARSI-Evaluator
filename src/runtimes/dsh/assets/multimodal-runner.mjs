import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { mkdir, writeFile } from "node:fs/promises";
import { mkdirSync, readFileSync, writeFileSync, renameSync, rmSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { join, resolve } from "node:path";

async function loadSdk(moduleBase) {
  const require = createRequire(moduleBase);
  const { DeepSeekHarness } = await import(pathToFileURL(require.resolve("@deepseek-ai/dsh-sdk-client")).href);
  const { lastAssistantStreamChunk } = await import(pathToFileURL(require.resolve("@deepseek-ai/dsh-llm/assistant-stream")).href);
  if (typeof DeepSeekHarness !== "function" || typeof lastAssistantStreamChunk !== "function")
    throw new Error("DSH multimodal SDK exports are missing");
  return { DeepSeekHarness, lastAssistantStreamChunk };
}

if (process.argv[2] === "--probe") {
  await loadSdk(resolve(process.argv[3]));
  process.exit(0);
}

const chunks = [];
let inputBytes = 0;
for await (const chunk of process.stdin) { inputBytes += chunk.length; if (inputBytes > 75 * 1024 * 1024) throw new Error("DSH input exceeds 75 MiB"); chunks.push(chunk); }
const input = JSON.parse(Buffer.concat(chunks).toString("utf8"));
const emit = value => process.stdout.write(JSON.stringify({ schemaVersion: 1, ...value }) + "\n");
let harness;

const secret = process.env.ARSI_EVALUATOR_API_KEY ?? "";
const exportedImages = new Set();
const safe = value => {
  if (Array.isArray(value)) return value.map(safe);
  if (value && typeof value === "object") {
    const id = typeof value.attachmentId === "string" ? /^sha256:([a-f0-9]{64})$/.exec(value.attachmentId)?.[1] : undefined;
    if (id && typeof value.mediaType === "string" && value.mediaType.startsWith("image/")) {
      if (!exportedImages.has(id)) {
        // The pinned DSH attachment-local backend stores admitted and tool images here.
        // Export only references from this session, never the shared home's whole store.
        const bytes = readFileSync(join(input.home, "attachments", "v1", "objects", id.slice(0, 2), id));
        if (createHash("sha256").update(bytes).digest("hex") !== id) throw new Error("DSH image attachment digest mismatch");
        mkdirSync(join(input.outputDir, "media"), { recursive: true });
        writeFileSync(join(input.outputDir, "media", id), bytes);
        exportedImages.add(id);
      }
      return { ...value, artifact: "media/" + id };
    }
    if (value.type === "image" && typeof value.data === "string") {
      const bytes = Buffer.from(value.data, "base64");
      const sha256 = createHash("sha256").update(bytes).digest("hex");
      mkdirSync(join(input.outputDir, "media"), { recursive: true });
      writeFileSync(join(input.outputDir, "media", sha256), bytes);
      const { data, ...rest } = value;
      return { ...rest, artifact: "media/" + sha256 };
    }
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, safe(item)]));
  }
  return typeof value === "string" && secret ? value.replaceAll(secret, "[redacted]") : value;
};
const key = input.key;
const steps = [];
const meta = { run_id: key.runId, task_id: key.taskId, attempt_id: key.attemptId, revision: 0, complete: false, status: "running" };
const metrics = { total_steps: 0 };
const trajectory = { schema_version: "ATIF-v1.7", session_id: key.attemptId, trajectory_id: key.attemptId,
  agent: { name: "dsh", version: "unknown", model_name: safe(input.model) }, steps, extra: meta, final_metrics: metrics };
let lastCheckpoint = 0;
const record = (type, data) => {
  mkdirSync(input.outputDir, { recursive: true });
  const at = new Date().toISOString();
  meta.revision++;
  if (type === "start") {
    meta.started_at = at;
    steps.push({ step_id: 1, source: "user", timestamp: at, message: [{ type: "text", text: safe(input.prompt) },
      ...input.media.map(item => {
        const image = safe({ type: "image", data: item.data, mimeType: item.mediaType });
        if (["image/png", "image/jpeg", "image/webp", "image/gif"].includes(item.mediaType))
          return { type: "image", source: { media_type: item.mediaType, path: image.artifact } };
        return { type: "text", text: image.artifact };
      })], extra: safe(data) });
  } else if (type === "usage") {
    if (data.inputTokens != null) metrics.total_prompt_tokens = data.inputTokens;
    if (data.outputTokens != null) metrics.total_completion_tokens = data.outputTokens;
    if (data.totalTokens != null) metrics.extra = { total_tokens: data.totalTokens };
  } else if (type === "end") {
    Object.assign(meta, { complete: true, status: data.status, ended_at: at });
    steps.push({ step_id: steps.length + 1, source: "agent", timestamp: at, message: safe(data.finalText ?? "") });
  } else {
    if (type === "error") Object.assign(meta, { status: "failed", ended_at: at });
    steps.push({ step_id: steps.length + 1, source: "system", timestamp: at, message: type, extra: { details: safe(data) } });
  }
  metrics.total_steps = steps.length;
  const now = Date.now();
  if (type === "dsh-notification" && now - lastCheckpoint < 500) return;
  lastCheckpoint = now;
  const path = join(input.outputDir, "trajectory.json");
  const temporary = path + "." + randomUUID() + ".tmp";
  try {
    writeFileSync(temporary, JSON.stringify(trajectory) + "\n", { mode: 0o600, flag: "wx", flush: true });
    renameSync(temporary, path);
  } finally { rmSync(temporary, { force: true }); }
};
record("start", { harness: "dsh", inputModalities: ["text", "image"], tools: "installed profile" });
try {
  const { DeepSeekHarness, lastAssistantStreamChunk } = await loadSdk(input.moduleBase);
  harness = new DeepSeekHarness({ dshBin: input.dsh, dshHome: input.home, profile: input.profile,
    patches: input.patches, cwd: input.workdir, processCwd: input.workdir,
    provider: input.provider, model: input.model,
    ...(input.reasoningEffort === undefined ? {} : { reasoningEffort: input.reasoningEffort }), env: process.env });
  const stop = () => { void harness.close(); };
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  let lastActivity = 0;
  const result = await harness.run([{ type: "text", text: input.prompt }, ...input.media.map(item => ({ type: "image", data: item.data, mimeType: item.mediaType }))], {
    onNotification: notification => {
      record("dsh-notification", notification);
      if (Date.now() - lastActivity > 200) { lastActivity = Date.now(); emit({ type: "activity", activity: { message: "DSH processing multimodal input" } }); }
    },
  });
  await mkdir(input.outputDir, { recursive: true });
  const session = safe({ sessionId: result.sessionId, finishReason: result.finishReason });
  meta.native_events = [session];
  await writeFile(join(input.outputDir, "session.jsonl"), JSON.stringify(session) + "\n");
  if (result.finishReason !== "completed" && result.finishReason !== "max-tokens") throw new Error("DSH turn ended with " + result.finishReason);
  const samples = result.events.filter(event => ["assistant/attempt", "assistant/message"].includes(event.type))
    .map(event => event.data.usage ?? lastAssistantStreamChunk(event.data.stream, "usage")?.usage);
  const sum = key => samples.length && samples.every(sample => typeof sample?.[key] === "number")
    ? samples.reduce((total, sample) => total + sample[key], 0) : null;
  const usage = { inputTokens: sum("inputTokens"), outputTokens: sum("outputTokens"), totalTokens: sum("totalTokens") };
  record("usage", usage);
  record("end", { status: "completed", finalText: result.finalResponse });
  if (result.finishReason === "max-tokens") emit({ type: "warning", code: "SOLVER_OUTPUT_LIMIT", message: "DSH model output was truncated" });
  emit({ type: "result", result: { finalText: result.finalResponse, usage } });
} catch (error) {
  const secret = process.env.ARSI_EVALUATOR_API_KEY ?? "";
  const message = String(error.message);
  record("error", { message });
  emit({ type: "error", code: error.code === "MODULE_NOT_FOUND" ? "BENCHMARK_UNSUPPORTED" : "SOLVER_PROTOCOL_INVALID",
    message: secret ? message.replaceAll(secret, "[redacted]") : message });
  process.exitCode = 1;
} finally {
  await harness?.close();
}
