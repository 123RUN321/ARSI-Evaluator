import { stageAuthentication, officialEnvironment } from "./runtimes/shared/assets/native-auth.mjs";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { launchCodeCli, acpRun } from "./runtimes/shared/assets/native-code-launch.mjs";

await launchCodeCli({
  entry: "node_modules/@moonshot-ai/kimi-code/dist/main.mjs",
  async configure({ native, home, endpoint, env, api, model, token, maxTokens, contextWindow, reasoningEffort, maxTurns, supportsImages, toolPolicy }) {
    if (native) {
      const clean = officialEnvironment(env);
      for (const key of Object.keys(env)) if (!Object.hasOwn(clean, key)) delete env[key];
    }
    env.EVALUATOR_DISABLE_MCP = toolPolicy.mcp === "disabled" ? "1" : "0";
    env.EVALUATOR_DISABLE_SKILLS = toolPolicy.skills === "disabled" ? "1" : "0";
    env.KIMI_CODE_HOME = join(home, "kimi");
    // Kimi only reads project MCP configuration from a trusted workspace.
    env.KIMI_CODE_TRUST_WORKSPACE = "true";
    await stageAuthentication(home, native);
    if (!native) env.EVALUATOR_MODEL_TOKEN = token;
    await mkdir(env.KIMI_CODE_HOME, { recursive: true });
    const type = { "openai-completions": "openai", "openai-responses": "openai_responses", "anthropic-messages": "anthropic" }[api];
    const disabled = [];
    if (toolPolicy.webSearch === "disabled") disabled.push("WebSearch");
    if (toolPolicy.webFetch === "disabled") disabled.push("FetchURL");
    if (toolPolicy.subagent === "disabled") disabled.push("Agent", "AgentSwarm", "Task", "CreateSubagent", "AgentTask");
    if (toolPolicy.skills === "disabled") disabled.push("Skill");
    const tools = `disabled = ${JSON.stringify(disabled)}`;
    const alias = native ? "kimi-code/" + model : "evaluator";
    const config = [
      `default_model = ${JSON.stringify(alias)}`, 'default_permission_mode = "auto"', 'telemetry = false',
      ...(native ? [
        '[providers."managed:kimi-code"]', 'type = "kimi"', 'base_url = "https://api.kimi.com/coding/v1"',
        'oauth = { storage = "file", key = "oauth/kimi-code" }',
        `[models.${JSON.stringify(alias)}]`, 'provider = "managed:kimi-code"',
      ] : [
      '[providers.evaluator]', `type = ${JSON.stringify(type)}`, `base_url = ${JSON.stringify(api === "anthropic-messages" ? endpoint.replace(/\/v1$/u, "") : endpoint)}`,
      'api_key_env = "EVALUATOR_MODEL_TOKEN"', '[models.evaluator]', 'provider = "evaluator"']),
      `model = ${JSON.stringify(model)}`, `max_context_size = ${contextWindow ?? 200000}`,
      ...(maxTokens === undefined ? [] : [`max_output_size = ${maxTokens}`]),
      `capabilities = ${JSON.stringify(["tool_use", ...(supportsImages ? ["image_in"] : []), ...(reasoningEffort === undefined ? [] : ["thinking"])])}`,
      ...(reasoningEffort === undefined ? [] : [`support_efforts = ${JSON.stringify([reasoningEffort])}`]),
      '[tools]', tools, ...(maxTurns === undefined ? [] : ['[loop_control]', `max_steps_per_turn = ${maxTurns}`]),
    ].join("\n") + "\n";
    await writeFile(join(env.KIMI_CODE_HOME, "config.toml"), config, { mode: 0o600 });
    return { args: ["acp"], modeId: "yolo", effortConfigId: "thinking" };
  },
  run: acpRun,
});
