import type { InferenceEngineFieldsMessageKey } from '../inferenceEngineFields'

export default {
  title: "Engines and remote connections",
  drawingEngine: "Drawing engine",
  filmEngine: "Short film video engine",
  videoEngine: "Video engine",
  remoteAddress: "Remote HUIYU address",
  acceptRemote: "Allow other HUIYU instances to generate images on this computer",
  port: "Listening port",
  key: "Connection key (64 hexadecimal digits)",
  hide: "Hide",
  show: "Show",
  generate: "Generate",
  modelPaths: "Configure model paths",
  backToVideo: "Back to short films",
  prepareLocal: "Set up local models",
  native: "Local native",
  remote: "Remote HUIYU",
} satisfies Readonly<Record<InferenceEngineFieldsMessageKey, string>>
