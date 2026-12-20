<script setup lang="ts">
import { drawingCastEditorText as panelText } from '@/i18n/drawingCastEditor'
import { computed, nextTick, ref, useId } from 'vue'
import ArchiveIcon from '@/components/visual/ArchiveIcon.vue'
import StudioSelect from '@/components/ui/StudioSelect.vue'
import { useFluidDialog } from '@/composables/useFluidDialog'
import type { CastGender, CastMember } from '@/types/prompt'

type OriginalIdentity = Pick<CastMember, 'name' | 'appearance' | 'gender'>
const emit = defineEmits<{ save: [characterId: string | null, identity: OriginalIdentity] }>()
const dialog = ref<HTMLDialogElement | null>(null)
const nameField = ref<HTMLInputElement | null>(null)
const motion = useFluidDialog(dialog)
const id = useId()
const actorId = ref<string | null>(null)
const name = ref('')
const appearance = ref('')
const gender = ref<CastGender>('girl')
const showError = ref(false)
const genders = computed(() => [{ value: 'girl', label: panelText('female') }, { value: 'boy', label: panelText('male') }, { value: 'other', label: panelText('other') }])

function open(source: HTMLElement, member?: CastMember) {
  actorId.value = member?.characterId ?? null
  name.value = member?.name ?? ''
  appearance.value = member?.appearance ?? ''
  gender.value = member?.gender ?? 'girl'
  showError.value = false
  motion.open(source)
}

function setGender(value: string | number) {
  if (value === 'girl' || value === 'boy' || value === 'other') gender.value = value
}

async function save() {
  const actorName = name.value.trim(), actorAppearance = appearance.value.trim()
  if (!actorName && !actorAppearance) {
    showError.value = true
    await nextTick()
    nameField.value?.focus()
    return
  }
  motion.close()
  emit('save', actorId.value, { name: actorName, appearance: actorAppearance, gender: gender.value })
}

defineExpose({ open })
</script>

<template>
  <Teleport to="body">
    <dialog ref="dialog" class="original-actor-dialog" :aria-labelledby="id + '-title'" @cancel.prevent="motion.close()">
      <form class="original-actor-form" @submit.prevent="save">
        <header>
          <h2 :id="id + '-title'">{{ actorId ? panelText('editOriginal') : panelText('addOriginal') }}</h2>
          <button class="btn btn-quiet btn-icon btn-sm" type="button" :aria-label="panelText('closeOriginal')" @click="motion.close()">
            <ArchiveIcon name="close" />
          </button>
        </header>
        <p :id="id + '-help'">{{ panelText('atLeastOne') }}</p>
        <div class="original-actor-field">
          <label :for="id + '-name'">{{ panelText('name') }}</label>
          <input :id="id + '-name'" ref="nameField" v-model="name" autofocus class="input" type="text" maxlength="80"
            :aria-describedby="id + '-help'" :aria-invalid="showError && !name.trim() && !appearance.trim() || undefined"
            :placeholder="panelText('nameExample')" />
        </div>
        <div class="original-actor-field">
          <label :for="id + '-appearance'">{{ panelText('appearance') }}</label>
          <textarea :id="id + '-appearance'" v-model="appearance" class="textarea" rows="3" maxlength="400"
            :aria-describedby="id + '-help'" :placeholder="panelText('appearanceExample')" />
        </div>
        <div class="original-actor-field">
          <label :for="id + '-gender'">{{ panelText('gender') }}</label>
          <StudioSelect :id="id + '-gender'" :model-value="gender" :options="genders" :label="panelText('gender')" @update:model-value="setGender" />
        </div>
        <p v-if="showError && !name.trim() && !appearance.trim()" class="original-actor-error" role="alert">{{ panelText('nameRequired') }}</p>
        <footer>
          <button class="btn btn-quiet" type="button" @click="motion.close()">{{ panelText('cancel') }}</button>
          <button class="btn btn-primary" type="submit">{{ actorId ? panelText('saveChanges') : panelText('add') }}</button>
        </footer>
      </form>
    </dialog>
  </Teleport>
</template>

<style scoped>
.original-actor-dialog {
  inset: var(--desktop-chrome-height, 0px) 0 0;
  margin: auto;
  inline-size: min(28rem, calc(100vw - 2rem));
  max-block-size: calc(100dvh - var(--desktop-chrome-height, 0px) - 2rem);
  overflow: auto;
  padding: var(--s-5);
  border: 1px solid var(--border-soft);
  border-radius: var(--r-xl);
  background: var(--bg-surface);
  color: var(--text-primary);
  box-shadow: var(--shadow-lg);
}
.original-actor-dialog::backdrop { background: var(--art-scrim); }
.original-actor-form, .original-actor-field { display: grid; gap: var(--s-3); min-inline-size: 0; }
.original-actor-field { gap: var(--s-1); }
.original-actor-form header, .original-actor-form footer { display: flex; align-items: center; gap: var(--s-2); }
.original-actor-form header { justify-content: space-between; }
.original-actor-form footer { justify-content: flex-end; }
.original-actor-form h2 { margin: 0; font-size: var(--fs-title-xs); }
.original-actor-form p, .original-actor-form label { margin: 0; color: var(--text-secondary); font-size: var(--fs-label); }
.original-actor-form .original-actor-error { color: var(--danger-text); }
</style>
