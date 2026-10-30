import test from 'node:test';
import assert from 'node:assert/strict';
import {mediaRuntime, MEDIA_RUNTIME_SCHEMA} from './media-runtime.mjs';

test('media runtime prefers the neutral config and keeps the legacy Genie shape working during migration', () => {
  const inspection = {workers: {one: {container: 'a'.repeat(64), ssh: ['host']}}};
  const neutral = mediaRuntime({media_runtime: {python: '/media/python', inspection}});
  assert.equal(neutral.schema, MEDIA_RUNTIME_SCHEMA);
  assert.equal(neutral.source, 'media_runtime');
  assert.equal(neutral.python, '/media/python');
  assert.equal(neutral.inspection, inspection);

  const legacy = mediaRuntime({genie_chat: {python: '/legacy/python', inspection}});
  assert.equal(legacy.source, 'genie_chat');
  assert.equal(legacy.python, '/legacy/python');
  assert.equal(legacy.inspection, inspection);

  const mixed = mediaRuntime({media_runtime: {python: '/new/python'}, genie_chat: {python: '/old/python', inspection}});
  assert.equal(mixed.source, 'mixed');
  assert.equal(mixed.python, '/new/python');
  assert.equal(mixed.inspection, inspection);

  const none = mediaRuntime({});
  assert.equal(none.source, 'none');
  assert.equal(none.python, null);
  assert.equal(none.inspection, null);
});
