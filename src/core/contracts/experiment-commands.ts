import type { EffectiveConfig } from "./config.js";
import type { PluginRole } from "./plugin.js";
import type { JsonValue } from "./task.js";

export type ExperimentCommandContext = {
  experiment: EffectiveConfig;
  directory: string;
  origins: Record<string, string>;
};
type DoctorChecks = {
  directory: string;
  signal: AbortSignal;
  check: (name: string, probe: () => Promise<unknown>) => Promise<void>;
};
export type DoctorContext<R extends PluginRole = "benchmark"> = R extends "metrics" | "reporter"
  ? DoctorChecks
  : DoctorChecks & ExperimentCommandContext & (R extends "benchmark" | "solver" | "verifier" ? { serviceKey?: string } : {});

/** Optional callbacks owned by a registered component. Inspect must be offline and side-effect free. */
export type ExperimentCommands<T, R extends PluginRole = "benchmark"> = {
  doctor?: (config: T, context: DoctorContext<R>) => Promise<void>;
  inspect?: (config: T, context: ExperimentCommandContext) => CommandPreview | undefined;
  inspectRuntime?: (config: T, context: ExperimentCommandContext & {
    environment: NodeJS.ProcessEnv;
    signal: AbortSignal;
  }) => Promise<SolverRuntimeInspection>;
};
export type SolverRuntimeInspection = {
  harness?: string;
  source: "default" | "version" | "path" | "local" | "plugin";
  kind: "managed" | "checkout" | "package" | "binary" | "builtin" | "remote" | "plugin" | "unknown";
  version?: string;
  artifactPlatform?: string;
  preparation?: "install" | "reuse" | "build" | "copy";
  buildSystem?: string;
  dependencyLock?: string;
  reproducibility?: "locked" | "limited" | "pending";
  validation?: { layout: "passed"; toolPolicy: "passed" | "pending"; platform: "passed" | "pending"; protocol: "pending" };
  status: "recognized" | "unavailable";
  diagnostic?: string;
};
export type CommandPreview = {
  executable: string;
  arguments: string[];
  plannedCommands: { point: string; argv: string[] }[];
  actualCommandArtifact?: string;
  service?: string;
  concurrency?: number[] | "configured";
  managed?: string[];
  sources?: Record<string, JsonValue>;
};
