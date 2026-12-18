import * as path from "node:path";

export const AGENT_EXTENSION_RELATIVE_PATH = path.join("dist", "omp-ide-bridge.mjs");

export function agentExtensionPath(extensionPath: string): string {
  return path.join(extensionPath, AGENT_EXTENSION_RELATIVE_PATH);
}
