import { shallowRef } from 'vue'

export const startupProfilePending = shallowRef(false)
export const startupHomePreview = shallowRef(false)
let initialProfile: Promise<unknown> = Promise.resolve()

export function setStartupProfile(pending: Promise<unknown>, previewHome = false) {
  startupProfilePending.value = true
  startupHomePreview.value = previewHome
  const current = pending.finally(() => {
    if (current === initialProfile) { startupProfilePending.value = false; startupHomePreview.value = false }
  })
  void current.catch(() => {})
  initialProfile = current
}

export function whenStartupProfileReady() { return initialProfile }
