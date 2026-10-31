// Loaded only inside a SideCar helper process. It removes every mutation path:
// no edit/write tools, no shell, and read tools cannot escape the project or
// open private files. `sidecar_readonly` is the only command surface.
import fs from 'node:fs';
import path from 'node:path';
import { Type } from 'typebox';
import { commandForAction, isPathInside, isSensitivePath, outputLimit, READONLY_ACTIONS } from '../lib/guard.mjs';

export default function sidecarGuard(pi) {
  const project = process.env.SIDECAR_PROJECT;
  if (!project) throw new Error('SIDECAR_PROJECT is required for the SideCar guard');

  pi.registerTool({
    name: 'sidecar_readonly',
    label: 'SideCar read-only command',
    description: 'Run a fixed, non-mutating inspection command inside the project. No shell, no edits, no network, no writes.',
    parameters: Type.Object({
      action: Type.String({ enum: [...READONLY_ACTIONS], description: 'Inspection action' }),
      path: Type.Optional(Type.String({ description: 'Project-relative file or directory' })),
      pattern: Type.Optional(Type.String({ description: 'Search pattern for action=search' })),
      limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 200, description: 'Line limit for git_log' })),
    }),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async execute(_toolCallId, params, signal) {
      try {
        const invocation = commandForAction(params.action, {
          cwd: project,
          path: params.path,
          pattern: params.pattern,
          limit: params.limit,
          node: process.execPath,
        });
        const result = await pi.exec(invocation.command, invocation.args, {
          cwd: invocation.cwd,
          timeout: 15_000,
          signal,
        });
        const text = outputLimit([result.stdout, result.stderr].filter(Boolean).join('\n').trim());
        return {
          content: [{ type: 'text', text: text || `(no output; exit ${result.code})` }],
          details: { action: params.action, exit_code: result.code, command: invocation.command, args: invocation.args },
          isError: result.code !== 0,
        };
      } catch (error) {
        return {
          content: [{ type: 'text', text: `SideCar refused: ${error instanceof Error ? error.message : String(error)}` }],
          details: { action: params.action, refused: true },
          isError: true,
        };
      }
    },
  });

  const blockedRead = target => {
    if (isSensitivePath(target, { cwd: project })) return true;
    try {
      const real = fs.realpathSync(path.resolve(project, target));
      return !isPathInside(real, project) || isSensitivePath(real, { cwd: project });
    } catch {
      return false;
    }
  };

  pi.on('tool_call', event => {
    if (event.toolName === 'bash' || event.toolName === 'write' || event.toolName === 'edit' || event.toolName === 'powershell') {
      return { block: true, reason: 'SideCar is read-only. Use sidecar_readonly for fixed inspection commands.' };
    }
    if (!['read', 'grep', 'find', 'ls'].includes(event.toolName)) return;
    const input = event.input ?? {};
    const target = input.file_path ?? input.path;
    if (target && blockedRead(target)) {
      return { block: true, reason: 'SideCar will not read private, generated, or out-of-project paths.' };
    }
  });
}
