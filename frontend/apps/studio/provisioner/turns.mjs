/**
 * Lets one piece of work run per key, for work that would get in its own way twice at once.
 * `take` answers a function that ends the turn, or null while another has it.
 */
export function createTurns() {
  const taken = new Set()
  return {
    take(key) {
      if (taken.has(key)) return null
      taken.add(key)
      return () => taken.delete(key)
    },
  }
}
