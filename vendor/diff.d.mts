export function structuredPatch(
  oldName: string, newName: string, oldText: string, newText: string,
  oldLabel: undefined, newLabel: undefined, options: { context: number; timeout: number; maxEditLength: number }
): { hunks: Array<{ oldStart: number; oldLines: number; newStart: number; newLines: number; lines: string[] }> } | undefined
