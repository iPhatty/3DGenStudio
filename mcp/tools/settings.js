import { z } from 'zod';
import { toolHandler } from '../client.js';
import { collectSecretPaths, redactSecrets } from '../../settingsSecrets.js';

// /api/settings already masks secrets; redacting again here keeps MCP output
// masked even if it ever talks to a backend that does not. Writes refuse
// credential fields outright (collectSecretPaths), because reads are redacted
// and a round trip would otherwise overwrite a real key with the placeholder.

export function registerSettingsTools(server, { api }) {
  server.registerTool('get_settings', {
    title: 'Get settings (redacted)',
    description: 'Read the app settings — which AI providers and custom APIs are configured (their ids for selectedApi), service URLs (ComfyUI, mesh tools, rigging), and preferences. All API keys and secrets are redacted.',
    annotations: { readOnlyHint: true }
  }, toolHandler(async () => redactSecrets(await api.apiJson('GET', '/settings'))));

  server.registerTool('update_settings', {
    title: 'Update settings',
    description: 'Update app settings. The object is DEEP-MERGED into the current settings, so pass only the keys you want to change — e.g. {"comfyui": {"url": "http://127.0.0.1:8188"}} or {"apis": {"meshtools": {"url": "http://127.0.0.1:8200"}}}. Call get_settings first to see the exact shape. Credentials CANNOT be written through MCP: any key that looks like an api key, secret, token, password, or credential is refused, because reads are redacted and a round trip would otherwise overwrite a real key with the redaction placeholder. Set those in the app\'s Settings dialog instead. Returns the merged settings, redacted.',
    inputSchema: {
      settings: z.record(z.string(), z.any()).describe('Partial settings object, deep-merged into the current settings.')
    }
  }, toolHandler(async ({ settings }) => {
    if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
      throw new Error('settings must be an object.');
    }
    const secrets = collectSecretPaths(settings);
    if (secrets.length) {
      throw new Error(
        `Refusing to write credential fields over MCP: ${secrets.join(', ')}. `
        + 'Set API keys and secrets in the app\'s Settings dialog — reads are redacted here, so writing them back would destroy the stored values.'
      );
    }
    if (!Object.keys(settings).length) {
      throw new Error('Provide at least one setting to change.');
    }
    return redactSecrets(await api.apiJson('POST', '/settings', { body: settings }));
  }));

  server.registerTool('get_system_stats', {
    title: 'Get system stats',
    description: 'Live CPU, RAM, and GPU usage of the machine running 3D Gen Studio.',
    annotations: { readOnlyHint: true }
  }, toolHandler(async () => api.apiJson('GET', '/system/stats')));
}
