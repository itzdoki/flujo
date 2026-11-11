import assert from 'node:assert/strict';
import { test } from 'node:test';
import { commandProblem, splitCommand } from './acceptance.ts';

const ALLOW = ['git grep', 'npx jest'];

test('escaped double quotes stay inside the argument', () => {
  // The command the plan wrote in FIN-1013, rejected before as "unclosed quotes".
  const cmd = 'git grep -l -e "status: 400, description: \\"Invalid limit or offset" -- src/report.controller.ts';
  assert.equal(commandProblem(cmd, ALLOW), undefined);
  assert.deepEqual(splitCommand(cmd), [
    'git',
    'grep',
    '-l',
    '-e',
    'status: 400, description: "Invalid limit or offset',
    '--',
    'src/report.controller.ts',
  ]);
});

test('an escaped backslash inside double quotes is one backslash', () => {
  assert.deepEqual(splitCommand('npx jest -t "a\\\\b"'), ['npx', 'jest', '-t', 'a\\b']);
});

test('single quotes keep backslashes as they are', () => {
  assert.deepEqual(splitCommand("npx jest -t 'a\\b'"), ['npx', 'jest', '-t', 'a\\b']);
});

test('shell characters inside quotes are allowed, outside are not', () => {
  assert.equal(commandProblem('npx jest -t "a|b"', ALLOW), undefined);
  assert.match(commandProblem('npx jest -t a|b', ALLOW) ?? '', /shell characters/);
  assert.match(commandProblem('npx jest \\"a', ALLOW) ?? '', /shell characters/);
});

test('an escaped quote cannot close the string', () => {
  assert.match(commandProblem('npx jest -t "a\\"', ALLOW) ?? '', /shell characters|unclosed/);
});
