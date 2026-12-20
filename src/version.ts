import { readFileSync } from 'node:fs'

// The installed manifest is the source of truth for both GitHub and MCP.
export const installedManifest: { version: string; capabilities: unknown; contributes: unknown } =
  JSON.parse(readFileSync(new URL('../orca-plugin.json', import.meta.url), 'utf8'))
export const pluginVersion = installedManifest.version
