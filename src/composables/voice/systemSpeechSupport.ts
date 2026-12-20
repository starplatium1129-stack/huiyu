export function isSystemSpeechSupported(): boolean {
  try {
    return typeof window !== 'undefined' && typeof window.SpeechSynthesisUtterance === 'function'
      && typeof window.speechSynthesis?.speak === 'function' && typeof window.speechSynthesis.cancel === 'function'
  } catch { return false }
}
