import type { ExecutionConfig } from "../core/contracts/config.js";
import type { Deployment } from "./deployment.js";

import type { JsonValue } from "../core/contracts/task.js";

export type LoadedConfig = ExecutionConfig & {
  deployment?: Deployment;
  publicExperiment?: JsonValue;
  /** Input names for inspection and export. Workers receive only resolved services. */
  serviceGateways?: Record<string, string>;
};
