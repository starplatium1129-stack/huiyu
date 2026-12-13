import { defineAsyncComponent } from 'vue'

// The room and companion mount the character stage on entry. Keep playback
// and framing controls lazy in all three consumers, sharing each pending load.
export const StudioSlider = defineAsyncComponent(() => import('./ui/StudioSlider.vue'))
export const ToggleSwitch = defineAsyncComponent(() => import('./visual/ToggleSwitch.vue'))
