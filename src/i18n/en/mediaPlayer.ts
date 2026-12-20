import type { MediaPlayerMessageKey } from '../mediaPlayer'

export default {
  captions: "Chinese subtitles",
  cancelPlay: "Cancel playback of {name}",
  pause: "Pause {name}",
  play: "Play {name}",
  position: "Playback position for {name}",
  unmute: "Unmute {name}",
  mute: "Mute {name}",
  exitFullscreen: "Exit full screen for {name}",
  fullscreen: "Play {name} in full screen",
  transcript: "View transcript",
  playbackFailed: "This media can’t play right now. Reload the saved result or download it to view it.",
  loading: "Loading…",
  reload: "Reload",
  workspaceChanged: "The workspace changed. Return to the original workspace to load this result.",
  disconnected: "The result’s workspace isn’t connected. Restore the original connection.",
  renewFailed: "Playback access couldn’t be renewed.",
  invalid: "The playback authorization response was invalid. Reload to try again.",
  timeout: "Renewing playback access timed out. Try again.",
  unavailable: "Media is unavailable right now.",
} satisfies Readonly<Record<MediaPlayerMessageKey, string>>
