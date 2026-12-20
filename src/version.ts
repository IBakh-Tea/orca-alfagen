import { readFileSync } from 'node:fs'

// The installed manifest is the source of truth for both GitHub and MCP.
export const pluginVersion: string = JSON.parse(
  readFileSync(new URL('../orca-plugin.json', import.meta.url), 'utf8')
).version
