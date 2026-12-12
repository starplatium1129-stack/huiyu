import { test } from 'node:test'
import assert from 'node:assert/strict'
import { decodeStoryChapter, storyMessageRange, storyReadingTime, type StoryChapter } from '../../src/application/story/storyChapter.ts'
import { renderStoryHtml } from '../../src/application/story/storyHtml.ts'

const img = new Blob(['fake fixture image bytes'], { type: 'image/png' })
const clip = new Blob(['fake fixture wave bytes'], { type: 'audio/wav' })
const chapter: StoryChapter = {
  version: 1, id: 'fixture-chapter', characterId: 'nene', createdAt: 12,
  title: '</title><img src=x onerror=alert(1)>',
  backgroundId: 'back', media: [{id:'back', kind:'image', blob:img}, {id:'voice', kind:'audio', blob:clip}],
  omittedMedia: 0,
  lines: [
    {id:'a',role:'assistant',speaker:'宁宁',text:'</script><img src=x onerror=alert(1)> & 你好。',imageIds:[],audioIds:['voice'],affectionDelta:2,affectionScore:52},
    {id:'b',role:'user',speaker:'你',text:'不依赖语音。',imageIds:[],audioIds:[]},
  ],
}

test('story chapter round trip retains local only media and rejects dangling or unsafe entries', () => {
  assert.deepEqual(decodeStoryChapter(structuredClone(chapter)).lines, chapter.lines.map(line => ({
    ...line, portraitId:undefined,mood:undefined,location:undefined,outfit:undefined,affectionDelta:line.affectionDelta,affectionScore:line.affectionScore,
  })))
  assert.throws(() => decodeStoryChapter({ ...chapter, backgroundId:'other' }), /格式/)
  const svg = new Blob(['<svg>'], {type:'image/svg+xml'})
  assert.throws(() => decodeStoryChapter({ ...chapter, media:[{id:'back', kind:'image', blob:svg}] }), /格式/)
  assert.throws(() => decodeStoryChapter({ ...chapter, version:4 }), /格式/)
  const messages = [{mid:'a'},{mid:'b'},{mid:'c'}]
  assert.deepEqual(storyMessageRange(messages,'b','c'),messages.slice(1))
  assert.throws(() => storyMessageRange(messages,'b','a'), /区间/)
  assert.throws(() => storyMessageRange(messages,'lost','c'), /区间/)
})

test('portable visual novel escapes user content, embeds only approved data and degrades with missing audio', () => {
  const html = renderStoryHtml(chapter, {back:'data:image/png;base64,YQ==',voice:'https://bad.example/voice'})
  assert.match(html, /data:image\/png;base64,YQ==/)
  assert.ok(!html.includes('https://bad.example'))
  assert.ok(!html.includes('<img src=x'))
  assert.ok(!html.includes('</script><img'))
  assert.match(html, /script-src 'unsafe-inline'/)
  assert.match(html, /form-action 'none'/)
  const payload = html.match(/<script id="chapter-data" type="application\/json">([^<]*)<\/script>/)?.[1]
  assert.ok(payload)
  const parsed = JSON.parse(payload)
  assert.equal(parsed.lines[0].text, chapter.lines[0]?.text)
  assert.deepEqual(parsed.lines[0].audio, [])
  assert.match(parsed.lines[0].note, /当时好感 52/)
  assert.deepEqual(parsed.lines[1].audio, [])
  assert.equal(storyReadingTime(''), 1500)
})
