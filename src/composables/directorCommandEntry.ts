/** Shared entry for the navigation button; the dialog itself stays lazy. */
export const directorCommandEvent = 'huiyu:director-command'
export function openDirectorCommand() {
  window.dispatchEvent(new Event(directorCommandEvent))
}
export function isDirectorShortcut(event: KeyboardEvent) {
  return event.ctrlKey !== event.metaKey && !event.altKey && !event.shiftKey
    && event.key.toLowerCase() === 'k' && !event.isComposing && event.keyCode !== 229
}
