import type { NetworkAccess } from "../../core/contracts/network.js";
import type { RuntimeInstallation, ContainerPlatform } from "../../core/contracts/environment.js";

export type NativeAdapter = {
  builder?: URL;
  pinnedVersion?: (signal: AbortSignal) => Promise<string>;
  releasePlatform?: ContainerPlatform;
  project?: string;
  checkoutLocks?: readonly string[];
  javascriptEntry?: string;
  artifact?: { entry: string; required: string };
  resources?: readonly string[];
  executableResources?: readonly string[];
  platformPackage?: (root: string, manifest: Record<string, unknown>, environment: string, target?: ContainerPlatform) =>
    Promise<{ platform: string; vendor: { name: string; root: string } } | undefined>;
  latest?: (signal: AbortSignal, network?: NetworkAccess) => Promise<{ version: string; assets: Record<string, unknown> }>;
  install: (signal: AbortSignal, release?: { root: string; version: string }) => Promise<RuntimeInstallation>;
  probe: { args: string[]; flags: string[]; mcp?: boolean; acp?: string[]; env?: Record<string, string> };
  requiresPatch?: readonly string[];
  nativeNpm?: boolean;
  postinstall?: string;
  rebuild?: string;
  buildSystem?: string;
  version?: string;
  executable: readonly string[];
  npm?: string;
  entry?: string;
  checkout?: readonly string[];
  systemPackages?: readonly string[];
};
