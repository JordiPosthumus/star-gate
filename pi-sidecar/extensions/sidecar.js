// SideCar: a read-only background reviewer for Pi, powered by an idle Star Gate ring.
// Off by default. Enable per session with /sidecar whenfree or /sidecar on.
import { Box, Text } from '@earendil-works/pi-tui';
import { parseSidecarConfig } from '../lib/config.mjs';
import { createSidecarRuntime } from '../lib/runtime.mjs';

function noteComponent(text, theme) {
  const box = new Box(1, 1, value => theme.bg('customMessageBg', value));
  box.addChild(new Text(`${theme.fg('accent', '[SideCar]')} ${text}`, 0, 0));
  return box;
}

export default function sidecarExtension(pi) {
  const parsed = parseSidecarConfig();
  const runtime = createSidecarRuntime({
    pi,
    config: parsed.config,
    configErrors: parsed.errors,
    configMissing: parsed.missing,
  });

  pi.registerEntryRenderer('sidecar-note', (entry, _options, theme) => {
    const text = typeof entry?.data?.text === 'string' ? entry.data.text : 'SideCar note';
    return noteComponent(text, theme);
  });
  pi.registerMessageRenderer('sidecar-note', (message, _options, theme) => {
    const text = typeof message?.content === 'string' ? message.content : 'SideCar note';
    return noteComponent(text, theme);
  });

  pi.registerCommand('sidecar', {
    description: 'Read-only background reviewer using an idle Star Gate ring',
    handler: async (args, ctx) => runtime.command(args, ctx),
  });

  pi.on('session_start', (_event, ctx) => {
    runtime.attach(ctx);
    runtime.loadState(ctx.sessionManager.getBranch());
  });
  pi.on('session_shutdown', () => runtime.shutdown());
  pi.on('after_provider_response', event => runtime.onProviderResponse(event.headers));
  pi.on('agent_settled', (_event, ctx) => runtime.onSettled(ctx));

  return runtime;
}
