import { AntigravityRuntimeAdapter } from './antigravity-adapter.mjs';
import { DirectLlmRuntimeAdapter } from './direct-llm-adapter.mjs';

export function createRuntimeAdapter({
  config,
  memoryEngine,
  mcpServer = null,
  toolSchemaTokensEst = 680,
  onProfileFallback = null,
  logger = () => {},
}) {
  const mode = String(config?.runtime?.mode || 'antigravity').toLowerCase();
  if (mode === 'direct-llm' || mode === 'direct') {
    return new DirectLlmRuntimeAdapter({ config, memoryEngine, mcpServer, logger });
  }
  return new AntigravityRuntimeAdapter({ config, memoryEngine, toolSchemaTokensEst, onProfileFallback, logger });
}
