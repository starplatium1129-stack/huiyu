import catalog from '../tools/inference/adapter-models.json' with { type: 'json' }

// The browser receives only the fields selected by the studio-model-catalog plugin.
export const directModels = catalog.models
