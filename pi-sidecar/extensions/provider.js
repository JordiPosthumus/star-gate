// Loaded only inside a SideCar helper process. The parent passes the Stargate
// endpoint, API key, model alias and (when available) a ring-pinned DSG route.
export default function sidecarProvider(pi) {
  const baseUrl = (process.env.SIDECAR_STARGATE_URL || 'http://127.0.0.1:30000/v1').replace(/\/+$/, '');
  const apiKey = process.env.SIDECAR_API_KEY;
  const model = process.env.SIDECAR_MODEL;
  if (!apiKey) throw new Error('SIDECAR_API_KEY is required for the SideCar helper');
  if (!model) throw new Error('SIDECAR_MODEL is required for the SideCar helper');
  const headers = {};
  if (process.env.SIDECAR_ROUTE) headers['x-dsg-model'] = process.env.SIDECAR_ROUTE;
  if (process.env.SIDECAR_SESSION_KEY) headers['x-session-affinity'] = process.env.SIDECAR_SESSION_KEY;
  const contextWindow = Number(process.env.SIDECAR_MODEL_CONTEXT) || 524_288;
  const maxTokens = Number(process.env.SIDECAR_MODEL_MAX_TOKENS) || 32_768;
  pi.registerProvider('sidecar-stargate', {
    name: 'Star Gate (SideCar)',
    baseUrl,
    apiKey,
    api: 'openai-completions',
    authHeader: true,
    headers,
    models: [{
      type: 'chat',
      id: model,
      name: `${model} · SideCar`,
      reasoning: false,
      input: ['text'],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow,
      maxTokens,
    }],
  });
}
