import { decodeStoryChapter, storyMediaType, storyReadingTime, type StoryChapter } from './storyChapter.ts'
import { tAppStudio } from '../../i18n/appStudio.ts'
import { uiLocale } from '../../i18n/runtime.ts'

const safeJson = (value: unknown) => JSON.stringify(value).replace(/[<>&\u2028\u2029]/g, char =>
  '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0'),
)
const escape = (value: string) => value.replace(/[&<>"']/g, char =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char] ?? '',
)

function safeData(value: unknown, mime: string): string | undefined {
  if (typeof value !== 'string' || !value.startsWith(`data:${mime};base64,`)) return
  const payload = value.slice(value.indexOf(',') + 1)
  if (payload.length % 4 === 0 && /^[A-Za-z0-9+/]+={0,2}$/.test(payload)) return value
}

const playerData = `
const data=JSON.parse(document.getElementById('chapter-data').textContent)
`

const restoreSharedMedia = `const media=ref=>typeof ref==='number'?data.shared[ref-1]:ref
data.background=media(data.background)
for(const item of data.lines){
  item.portrait=media(item.portrait)
  item.images=item.images.map(media)
  item.audio=item.audio.map(media)
}
`

const player = `const title=document.querySelector('h1'), page=document.getElementById('page'), portrait=document.getElementById('portrait')
const artwork=document.getElementById('artwork'), speaker=document.getElementById('speaker'), line=document.getElementById('line')
const place=document.getElementById('place'), progress=document.getElementById('progress'), history=document.getElementById('history')
const back=document.getElementById('back'), next=document.getElementById('next'), auto=document.getElementById('auto'), play=document.getElementById('play')
let index=0, automatic=false, timer=0, session=0, audio=null
title.textContent=data.title
const show=(img,url)=>{if(url){img.src=url;img.hidden=false}else{img.removeAttribute('src');img.hidden=true}}
show(document.getElementById('background'),data.background)
function stop(){session++;clearTimeout(timer);if(audio){audio.onended=audio.onerror=null;audio.pause();audio.removeAttribute('src');audio.load();audio=null}}
function render(){
  const item=data.lines[index]
  speaker.textContent=item.speaker;line.textContent=item.text
  progress.textContent=(index+1)+' / '+data.lines.length
  place.textContent=item.note;back.disabled=index===0;next.disabled=index===data.lines.length-1
  play.disabled=!item.audio.length;auto.textContent=automatic?data.labels.pause:data.labels.auto
  show(portrait,item.portrait)
  artwork.replaceChildren(...item.images.map(url=>{const image=document.createElement('img');image.alt='';image.src=url;return image}))
}
function finish(pass){if(pass!==session||!automatic)return;if(index<data.lines.length-1)go(index+1);else{automatic=false;render()}}
function say(force=false){
  const pass=session,item=data.lines[index]
  if(!automatic&&!force)return
  let i=0
  const later=()=>{if(pass!==session)return;clearTimeout(timer);if(automatic)timer=setTimeout(()=>finish(pass),item.delay)}
  const own=()=>{
    if(pass!==session)return
    if(i>=item.audio.length){if(i)finish(pass);else later();return}
    audio=new Audio(item.audio[i++]);const current=audio
    current.onended=()=>{if(pass===session){clearTimeout(timer);own()}}
    current.onerror=later
    timer=setTimeout(()=>{current.pause();later()},45000)
    current.play().then(()=>{if(pass===session&&audio===current)clearTimeout(timer)}).catch(later)
  }
  own()
}
function go(n){stop();index=Math.max(0,Math.min(data.lines.length-1,n));render();say()}
data.lines.forEach((item,i)=>{
  const li=document.createElement('li'),button=document.createElement('button')
  button.textContent=item.speaker+'：'+item.text.slice(0,90);button.onclick=()=>go(i)
  li.append(button);history.append(li)
})
const advance=()=>{if(index<data.lines.length-1)go(index+1)}
back.onclick=()=>go(index-1);next.onclick=advance;page.onclick=advance
auto.onclick=()=>{stop();automatic=!automatic;render();say()}
play.onclick=()=>{stop();say(true)}
document.getElementById('hide').onclick=()=>document.body.classList.toggle('hide-controls')
document.addEventListener('keydown',event=>{
  if(event.code==='Escape')document.body.classList.remove('hide-controls')
  if(event.code==='Space'&&!['BUTTON','SUMMARY','INPUT','TEXTAREA'].includes(event.target.tagName)){event.preventDefault();advance()}
})
render()
`

// A single local portrait can appear in hundreds of lines. Count by media ID,
// not by comparing or hashing multi-megabyte data URLs.
function repeatedMedia(chapter: StoryChapter) {
  const seen = new Set<string>(), repeated = new Set<string>()
  const visit = (id?: string) => {
    if (!id) return
    if (seen.has(id)) repeated.add(id)
    else seen.add(id)
  }
  visit(chapter.backgroundId)
  for (const line of chapter.lines) {
    visit(line.portraitId)
    line.imageIds.forEach(visit)
    line.audioIds.forEach(visit)
  }
  return repeated
}

export interface StoryHtmlAppearance { style: 'atelier' | 'terraria' | 'manga'; theme: 'light' | 'dark' }

/** Only encodes explicit local assets. The embedded player never performs network requests. */
export function renderStoryHtml(chapter: StoryChapter, assets: Readonly<Record<string, string>>, appearance?: StoryHtmlAppearance): string {
  const style = appearance?.style === 'terraria' || appearance?.style === 'manga' ? appearance.style : 'atelier'
  const theme = appearance?.theme === 'light' ? 'light' : 'dark'
  const verified = decodeStoryChapter(chapter)
  const repeated = repeatedMedia(verified), shared: string[] = []
  const data = Object.create(null) as Record<string, string | number>
  for (const asset of verified.media) {
    const mime = storyMediaType(asset.kind, asset.blob.type)
    if (mime) {
      const value = safeData(assets[asset.id], mime)
      // One-based references survive the same missing-media filter as inline URLs.
      if (value) data[asset.id] = repeated.has(asset.id) ? shared.push(value) : value
    }
  }
  const payload = { title: verified.title, background: verified.backgroundId && data[verified.backgroundId],
    labels: { auto: tAppStudio('storyAutoPlay'), pause: tAppStudio('storyAutoPause') },
    shared: shared.length ? shared : undefined,
    lines: verified.lines.map(item => ({
      speaker: item.speaker, text: item.text, portrait: item.portraitId && data[item.portraitId],
      images: item.imageIds.map(key => data[key]).filter(Boolean), audio: item.audioIds.map(key => data[key]).filter(Boolean),
      delay: storyReadingTime(item.text),
      note: [item.location, item.outfit, item.mood, item.affectionScore === undefined ? '' : tAppStudio('storyAffectionScore', { score: item.affectionScore }), item.affectionDelta === undefined ? '' : tAppStudio('storyAffectionDelta', { delta: `${item.affectionDelta >= 0 ? '+' : ''}${item.affectionDelta}` })].filter(Boolean).join(' · '),
    })) }
  return `<!doctype html>
<html lang="${escape(uiLocale.value)}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; media-src data:; style-src 'unsafe-inline'; script-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<title>${escape(verified.title)}</title><style>
*{box-sizing:border-box}body{margin:0;background:#17151e;color:#fff6ec;font:16px/1.65 system-ui,sans-serif}
main{position:relative;max-width:70rem;margin:auto;padding:1rem}h1{font-size:1.35rem;margin:.25rem 0}
.stage{position:relative;min-height:22rem;overflow:hidden;background:#302a3d;isolation:isolate;border:1px solid #8b789f;border-radius:1rem}
.stage>img{position:absolute;width:100%;height:100%;object-fit:cover;inset:0;z-index:-1}.stage #portrait{inset:0 0 auto auto;width:55%;height:72%;object-fit:contain;object-position:bottom}.stage #artwork{position:absolute;inset:1rem auto auto 1rem;width:43%;height:50%;z-index:-1;display:flex;flex-wrap:wrap;gap:.3rem}.stage #artwork img{width:100%;height:100%;min-width:0;object-fit:contain;flex:1}.stage #artwork:has(img:nth-child(2)) img{width:45%;height:48%}
.page{display:flex;flex-direction:column;justify-content:flex-end;align-items:flex-start;gap:.35rem;min-height:22rem;width:100%;border:0;background:none;text-align:left;padding:1rem;color:inherit;cursor:pointer}
.panel{display:block;background:rgba(28,23,34,.93);border:1px solid #8b789f;padding:1rem;width:100%;border-radius:.6rem}.line{display:block;min-height:3rem;white-space:pre-wrap;overflow-wrap:anywhere}
.meta{color:#e6d8f2}.actions{display:flex;align-items:center;flex-wrap:wrap;gap:.5rem;margin-block:.75rem}button{font:inherit}
.actions button,details button{color:inherit;background:#3b2d4f;border:1px solid #8b789f;border-radius:.3rem;padding:.35rem .7rem;cursor:pointer}
button:focus-visible,summary:focus-visible{outline:2px solid #fbd78d;outline-offset:2px}button:disabled{opacity:.55;cursor:default}
details li{margin:.3rem 0}.hide-controls .actions,.hide-controls details,.hide-controls header,.hide-controls .panel{display:none}

body[data-theme=light]{background:#fcf3e4;color:#27212c}body[data-theme=light] .stage{background:#f1e0c7}
body[data-theme=light] .panel,body[data-theme=light] .actions button,body[data-theme=light] details button{background:#fff6e5;border-color:#856849}
body[data-theme=light] .meta{color:#594966}
body[data-style=manga] :is(.stage,.panel,button){border:2px solid currentColor;border-radius:4px;box-shadow:3px 3px currentColor}
body[data-style=terraria] :is(.stage,.panel,button){border-radius:0;border-width:2px}
body[data-style=terraria][data-theme=dark]{background:#11201a;color:#f5efce}
body[data-style=terraria][data-theme=dark] :is(.stage,.panel,.actions button,details button){background:#23372c;border-color:#b89155}
</style></head>
<body data-style="${style}" data-theme="${theme}"><main><header><h1></h1></header><div class="stage"><img id="background" alt="" hidden><img id="portrait" alt="" hidden><div id="artwork"></div>
<button class="page" id="page" type="button" aria-label="${escape(tAppStudio('storyNextLine'))}"><span class="panel"><strong id="speaker"></strong><span id="line" class="line"></span><small id="place" class="meta"></small></span></button></div>
<nav class="actions" aria-label="${escape(tAppStudio('storyReplayActionsAria'))}"><button id="back">${escape(tAppStudio('storyPrevLine'))}</button><button id="next">${escape(tAppStudio('storyNextLine'))}</button><button id="auto">${escape(tAppStudio('storyAutoPlay'))}</button><button id="play">${escape(tAppStudio('storyPlayVoice'))}</button><button id="hide">${escape(tAppStudio('storyHideUi'))}</button><span id="progress" aria-live="polite"></span></nav>
<details><summary>${escape(tAppStudio('storyHistoryTitle'))}</summary><ol id="history"></ol></details></main>
<script id="chapter-data" type="application/json">${safeJson(payload)}</script><script>${playerData}${shared.length ? restoreSharedMedia : ''}${player}</script></body></html>`
}
