// The services of a project that the main server may reach on a joined server, and the
// port each listens on. A request names a project and one of these roles, never an
// address, so the link cannot be used to reach anything else on a joined server.

export const TUNNEL_ROLES = { db: 5432, auth: 9999, rest: 3000, storage: 5000 }

const REF = /^[a-z][a-z0-9]{3,39}$/

/** "<ref>/<role>" gives where it leads on the joined server, or throws. */
export function tunnelTarget(target) {
  const [ref, role, ...rest] = String(target).split('/')
  if (rest.length || !REF.test(ref) || ref === 'default' || !Object.hasOwn(TUNNEL_ROLES, role)) {
    throw Object.assign(new Error('Not a project service'), { status: 404 })
  }
  return { ref, role, host: `socket-${ref}-${role}`, port: TUNNEL_ROLES[role] }
}
