/** The batch drawer is a presentation cue, not a new drawing or media visit. */
export function promptWorkspaceEntry(path: string, query: Readonly<Record<string, unknown>>): string {
  return JSON.stringify([path, { ...query, taskCenter: undefined }])
}
