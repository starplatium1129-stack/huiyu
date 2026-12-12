<template>
  <div class="dock-companion">
    <div class="dock-companion-choices" role="group" aria-label="选择互动角色">
      <button v-for="id in characterIds" :key="id" type="button" class="btn btn-ghost btn-sm" :aria-pressed="characterId === id"
        @click="choose(id)">{{ id === 'nene' ? '宁宁' : '夏目' }}</button>
    </div>
    <img class="dock-companion-portrait" :src="portrait" :alt="character.name" width="84" height="108" loading="lazy" decoding="async" />
    <p class="dock-companion-line" aria-live="polite">{{ line }}</p>
    <div class="dock-companion-choices" role="group" aria-label="离线角色互动">
      <button type="button" class="btn btn-ghost btn-sm" @click="greet">打个招呼</button>
      <button type="button" class="btn btn-ghost btn-sm" @click="offerIdea">给我一个点子</button>
    </div>
    <p class="dock-companion-note">侧栏互动离线运行，不会写入房间对话。</p>
  </div>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue'
import { CHARACTERS } from '@/config/characters'
import { pickEnvironmentGreeting } from '@/utils/companionBehavior'
import { resolveRuntimeUrl } from '@/platform/runtimeUrl'

const characterIds = ['nene', 'natsume'] as const
type CharacterId = typeof characterIds[number]
const characterId = ref<CharacterId>('nene')
const character = computed(() => CHARACTERS[characterId.value])
const portrait = computed(() => resolveRuntimeUrl(character.value.image))
const line = ref(character.value.roomMood)
let visit = 0
const ideas = {
  nene: ['试着只用月光和桌上的一盏灯，让画面像一本被悄悄翻开的书。', '选两种颜色吧。把比较亮的那一种，留给画面里最想让人看见的细节。'],
  natsume: ['只画咖啡馆打烊之后。让一只没被收走的杯子，交代刚刚发生过什么。', '把窗外的雨画得冷一点。玻璃上的那一小块暖光，留给主角。'],
}
function choose(id: CharacterId) { characterId.value = id; visit = 0; line.value = character.value.roomMood }
function greet() { line.value = pickEnvironmentGreeting(characterId.value, new Date(), visit++).line }
function offerIdea() {
  const lines = ideas[characterId.value]
  line.value = lines[visit++ % lines.length]!
}
</script>

<style scoped>
.dock-companion { display:grid; justify-items:start; gap:var(--s-3); }
.dock-companion-portrait { object-fit:cover; object-position:50% 24%; border-radius:var(--r-md); border:1px solid var(--border-soft); background:var(--bg-base); }
.dock-companion-line { margin:0; padding:var(--s-3); background:var(--bg-surface); border:1px solid var(--border-soft); border-radius:var(--r-md); overflow-wrap:anywhere; }
.dock-companion-note { margin:0; color:var(--text-secondary); font-size:var(--fs-label); }
.dock-companion-choices { display:flex; flex-wrap:wrap; gap:var(--s-1); }
.dock-companion-choices [aria-pressed='true'] { border-color:var(--border-strong); }
</style>
