import { rm } from "node:fs/promises";
import { EvaluatorError } from "../../core/errors/evaluator-error.js";
import type { EnvironmentSession } from "../../core/contracts/environment.js";
import type { NativeSolverBinding, ServiceBinding } from "../../core/contracts/plugin.js";

export type HarnessBinding = ServiceBinding | NativeSolverBinding;

export function authenticationEvidence(binding: HarnessBinding): Record<string, string> {
  return "native" in binding ? { authentication: "native", authenticationSource: binding.native.source } : {};
}

/** Secrets travel only in the launcher's stdin, never docker exec arguments. */
export async function subscription(binding: HarnessBinding, session: Pick<EnvironmentSession, "runtime" | "start" | "workdir" | "dispose" | "solveNetwork">,
  home: string, signal: AbortSignal) {
  if (!("native" in binding)) return undefined;
  if (session.solveNetwork === "none" || session.solveNetwork === "model-api" ||
      (!session.runtime?.persistent && session.solveNetwork !== undefined && session.solveNetwork !== "bridge"))
    throw new EvaluatorError("ENV_CAPABILITY_UNSUPPORTED", "Native login requires provider network access and Docker bridge networking");
  const lease = await binding.native.acquire(signal);
  return {
    input: { files: lease.files, oauthToken: lease.oauthToken },
    secrets: lease.secrets,
    async dispose() {
      try {
        // Independently confirm cleanup even when the launcher was killed mid-turn.
        if (session.runtime?.persistent) {
          await rm(home, { recursive: true, force: true, maxRetries: 3 });
        } else {
          const cleanup = await session.start({ executable: "node", args: ["-e",
            "require('node:fs').rmSync(process.argv[1], { recursive: true, force: true, maxRetries: 3 })", home],
            cwd: session.workdir, env: {}, inheritEnv: false, input: null }, AbortSignal.timeout(10000));
          if ((await cleanup.done).code !== 0) throw new Error("Runtime private directory removal failed");
        }
      } catch {
        const timeout = AbortSignal.timeout(15000);
        try { await session.dispose(timeout); }
        catch { throw new EvaluatorError("CLEANUP_FAILED", "Native authentication cleanup and session disposal could not be confirmed."); }
        throw new EvaluatorError("CLEANUP_FAILED", "Native authentication cleanup failed. Session discarded.");
      } finally {
        await lease.release();
      }
    },
  };
}
