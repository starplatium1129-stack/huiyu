import type { ShotInputsMessageKey } from '../shotInputs'

export default {
  boundVoice: " · Voiceover bound",
  title: "Character image and voiceover{value}",
  first: "Character image · First frame",
  choosePortrait: "Choose a portrait or variation version",
  audio: "Shot voiceover",
  chooseAudio: "Choose a WAV asset version",
  constraints: "Dialogue shots use the voiceover duration at 25 fps. Select a mono or stereo PCM WAV, up to 15 seconds and 20 MiB, sampled at 8–192 kHz.",
  importHelp: "Select Voiceover in the asset library and import a WAV, then bind it here.",
  namedVoice: "Voiceover for {title}",
  asset: "Asset",
  noFrame: "No first frame",
  noVoice: "No voiceover bound",
  voice: "Voiceover",
} satisfies Readonly<Record<ShotInputsMessageKey, string>>
