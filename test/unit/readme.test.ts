import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

test('the README testing example is test/unit/readme-example.test.ts, word for word', () => {
  const readme = readFileSync(new URL('../../README.md', import.meta.url), 'utf8').replaceAll('\r\n', '\n');
  const example = readFileSync(new URL('./readme-example.test.ts', import.meta.url), 'utf8').replaceAll('\r\n', '\n');
  const testing = readme.slice(readme.indexOf('## Testing your integration'));
  const block = /```ts\n([\s\S]*?)```/.exec(testing)?.[1];
  assert.equal(block, example.replace("'../../src/index.ts'", "'@portpowered/portos'"));
});
