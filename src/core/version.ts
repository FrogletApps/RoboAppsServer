export const DEFAULT_SERVER_NAME = "RoboApps Server";
export const SERVER_VERSION = "v2026.12.23+87";

export function resolveServerName(override?: string): string {
  const trimmed = typeof override === "string" ? override.trim() : "";
  return trimmed || DEFAULT_SERVER_NAME;
}
