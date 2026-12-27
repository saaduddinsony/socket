/** Where the member directory is kept. On its own, so that anything can ask for a fresh read. */
const shared = globalThis as unknown as { __socketDirectory?: unknown }

/** After this server changed a login, a role, an organization, a project or a branch. */
export function invalidateDirectory(): void {
  shared.__socketDirectory = undefined
}
