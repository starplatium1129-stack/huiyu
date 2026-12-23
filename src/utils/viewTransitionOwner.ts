// A document can display only one native snapshot pair. Relinquish the owner's
// *semantic* work (e.g. a pending palette change), not just its animation.
type Owner = 'route' | 'theme' | 'director-focus' | 'locale'
let current: { owner: Owner; interrupt: () => void } | undefined

export function interruptViewTransition(owner?: Owner): boolean {
  if (!current || (owner && current.owner !== owner)) return false
  const active = current
  current = undefined
  active.interrupt()
  return true
}

export function ownViewTransition(owner: Owner, interrupt: () => void): () => void {
  if (current && current.owner !== owner) {
    const previous = current
    current = undefined
    previous.interrupt()
  }
  const lease = { owner, interrupt }
  current = lease
  return () => { if (current === lease) current = undefined }
}
