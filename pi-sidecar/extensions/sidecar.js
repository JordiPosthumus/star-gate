// SideCar: a read-only background reviewer for Pi, powered by an idle Star Gate ring.
// Off by default. Enable per session with /sidecar whenfree or /sidecar on.
import { Box, Text } from '@earendil-works/pi-tui';
import { parseSidecarConfig } from '../lib/config.mjs';
import { createSidecarRuntime } from '../lib/runtime.mjs';
import { notePreview } from '../lib/review.mjs';

function noteComponent(text, theme, expanded = false, details = {}) {
  const box = new Box(1, 1, value => theme.bg('customMessageBg', value));
  if (expanded) {
    const full = typeof details.full_note === 'string' ? details.full_note : text;
    box.addChild(new Text(`${theme.fg('accent', '[SideCar]')} ${full}`, 0, 0));
    return box;
  }
  const preview = notePreview(text, details);
  const count = preview.count === 0 ? 'no findings' : `${preview.count} finding${preview.count === 1 ? '' : 's'}`;
  const context = [preview.ring, preview.elapsedMs !== null ? `${Math.max(0, Math.round(preview.elapsedMs / 1000))}s` : null].filter(Boolean).join(' · ');
  const lines = [`${theme.fg('accent', '[SideCar]')} ${count}${context ? ` · ${context}` : ''}`];
  if (preview.summary) lines.push(theme.fg('dim', preview.summary));
  for (const finding of preview.titles.slice(0, 3)) {
    const label = finding.severity === 'blocker' ? 'Blocker' : finding.severity === 'warning' ? 'Warning' : 'Note';
    const color = finding.severity === 'blocker' ? 'error' : finding.severity === 'warning' ? 'warning' : 'dim';
    lines.push(theme.fg(color, `  ${label} — ${finding.title}`));
  }
  if (preview.titles.length > 3) lines.push(theme.fg('dim', `  +${preview.titles.length - 3} more`));
  lines.push(theme.fg('dim', '  expand for evidence'));
  box.addChild(new Text(lines.join('\n'), 0, 0));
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

  pi.registerEntryRenderer('sidecar-note', (entry, { expanded } = {}, theme) => {
    const text = typeof entry?.data?.text === 'string' ? entry.data.text : 'SideCar note';
    return noteComponent(text, theme, expanded, entry?.data ?? {});
  });
  pi.registerMessageRenderer('sidecar-note', (message, { expanded } = {}, theme) => {
    const text = typeof message?.content === 'string' ? message.content : 'SideCar note';
    return noteComponent(text, theme, expanded, message?.details ?? {});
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
