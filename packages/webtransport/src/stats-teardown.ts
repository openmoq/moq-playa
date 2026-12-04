/** Internal capture seam shared by the connection and its optional report sources. */
export const statsTeardown = new WeakMap<object, Set<() => void>>();
export function freezeStats(connection: object): void {
  const captures = statsTeardown.get(connection);
  statsTeardown.delete(connection);
  for (const capture of captures ?? []) {
    try { capture(); } catch { /* Diagnostics must not interrupt terminal cleanup. */ }
  }
}
