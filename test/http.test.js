import test from 'node:test';
import assert from 'node:assert/strict';
import { parseRobots, robotsAllows, mapConcurrent } from '../src/core/http.js';

test('robots parser supports consecutive agents, wildcards, and allow precedence', () => {
  const rules = parseRobots('User-agent: foo\nUser-agent: bar\nDisallow: /*.pdf$\nAllow: /public/file.pdf\n', 'foo');
  assert.equal(robotsAllows(rules, 'https://x.test/a.pdf'), false);
  assert.equal(robotsAllows(rules, 'https://x.test/public/file.pdf'), true);
  const specific = parseRobots('User-agent: *\nDisallow: /\nUser-agent: foo\nAllow: /\n', 'foo');
  assert.equal(robotsAllows(specific, 'https://x.test/anything'), true);
});

test('concurrent mapping preserves input order and captures failures', async () => {
  const results = await mapConcurrent([1, 2, 3], 2, async (value) => {
    if (value === 2) throw new Error('bad');
    return value * 2;
  });
  assert.equal(results[0].value, 2);
  assert.equal(results[1].ok, false);
  assert.equal(results[2].value, 6);
});
