const isObject = value => value && typeof value === 'object' && !Array.isArray(value);

// Media execution needs a Python interpreter and a fixed inspection enrollment.
// Those are media-runtime settings, not Genie settings. The legacy `genie_chat`
// shape is still accepted during migration so an existing config keeps working.
export const MEDIA_RUNTIME_SCHEMA = 1;

export function mediaRuntime(config) {
  const current = isObject(config?.media_runtime) ? config.media_runtime : null;
  const legacy = isObject(config?.genie_chat) ? config.genie_chat : null;
  const currentPython = typeof current?.python === 'string' ? current.python : null;
  const currentInspection = isObject(current?.inspection) ? current.inspection : null;
  const python = currentPython ?? (typeof legacy?.python === 'string' ? legacy.python : null);
  const inspection = currentInspection ?? (isObject(legacy?.inspection) ? legacy.inspection : null);
  const source = currentPython !== null && currentInspection !== null
    ? 'media_runtime'
    : currentPython !== null || currentInspection !== null ? 'mixed'
      : python !== null || inspection !== null ? 'genie_chat' : 'none';
  return {
    schema: MEDIA_RUNTIME_SCHEMA,
    source,
    python,
    inspection,
  };
}
