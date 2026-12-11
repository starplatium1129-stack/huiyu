type Tagged = { readonly type: string }

export type TransitionTable<State extends Tagged, Event extends Tagged> = {
  readonly [Name in State['type']]: Readonly<Partial<Record<Event['type'], readonly State['type'][]>>>
}

export type TransitionResult<State> =
  | { readonly status: 'applied'; readonly state: State }
  | { readonly status: 'ignored'; readonly state: State }
  | { readonly status: 'illegal'; readonly state: State; readonly stateType: string; readonly eventType: string }

/** Reducers are pure. An undefined outcome is a guarded no-op (for example,
 * a completion whose ticket no longer owns the state), not an illegal event. */
export function defineStateMachine<State extends Tagged, Event extends Tagged>(
  table: TransitionTable<State, Event>,
  reduce: (state: State, event: Event) => State | undefined,
) {
  return (state: State, event: Event): TransitionResult<State> => {
    const stateType: State['type'] = state.type, eventType: Event['type'] = event.type
    const row = table[stateType]
    const destinations = row && Object.hasOwn(row, eventType) ? row[eventType] : undefined
    const illegal = (): TransitionResult<State> => ({ status: 'illegal', state, stateType, eventType })
    if (!destinations) return illegal()
    const next = reduce(state, event)
    if (next === undefined || next === state) return { status: 'ignored', state }
    return destinations.includes(next.type) ? { status: 'applied', state: next } : illegal()
  }
}

/** Imperative boundary: commit before dispatching effects. Never log payloads
 * (chat input, secrets, recipes) in a development diagnostic. */
export function dispatchTransition<State>(
  name: string,
  result: TransitionResult<State>,
  commit: (state: State) => void,
  options: { readonly dev?: boolean; readonly afterCommit?: () => void } = {},
): boolean {
  if (result.status !== 'applied') {
    if (result.status === 'illegal' && options.dev) {
      console.warn(`[${name}] illegal transition: ${result.stateType} + ${result.eventType}`)
    }
    return false
  }
  commit(result.state)
  options.afterCommit?.()
  return true
}
