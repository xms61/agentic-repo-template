import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { violations } from './guard-tool-use.mjs';

const GUARD = fileURLToPath(new URL('./guard-tool-use.mjs', import.meta.url));

const edit = (file_path) => ({ tool_name: 'Edit', tool_input: { file_path } });
const bash = (command) => ({ tool_name: 'Bash', tool_input: { command } });

test('allows ordinary edits and commands', () => {
  assert.deepEqual(violations(edit('/repo/src/app.ts')), []);
  assert.deepEqual(violations(edit('/repo/.env.example')), []);
  assert.deepEqual(violations(bash('npm run verify && git commit -m "fix: x"')), []);
  assert.deepEqual(violations(bash('cp .env.example .env.example.bak; echo $NODE_ENV; cat .envrc')), []);
  assert.deepEqual(violations(bash('node -e "console.log(process.env.HOME)"')), []);
});

test('blocks edits to env files, git internals, lockfiles and keys', () => {
  const paths = ['/repo/.env', '/repo/config/.env.local', '/repo/.git/config', '/repo/package-lock.json', '/repo/tls.pem'];
  assert.deepEqual(
    paths.map((path) => violations(edit(path)).length),
    [1, 1, 1, 1, 1],
  );
  assert.match(violations(edit('/repo/.env'))[0], /^Blocked edit of \/repo\/\.env: it holds local secrets/);
});

test('normalizes Windows paths', () => {
  assert.equal(violations({ tool_name: 'Write', tool_input: { file_path: 'C:\\repo\\.env' } }).length, 1);
});

test('blocks shell commands that read or write .env', () => {
  for (const command of ['cat .env', 'source ./.env', 'echo KEY=1 >> .env', 'grep TOKEN config/.env.production']) {
    assert.equal(violations(bash(command)).length, 1, command);
  }
  assert.equal(violations({ tool_name: 'PowerShell', tool_input: { command: 'Get-Content .env' } }).length, 1);
});

test('blocks skipping hooks and force pushes', () => {
  for (const command of [
    'git commit --no-verify -m x',
    'git commit -n -m x',
    'git commit -an -m x',
    'npm run verify && git commit -m "fix: x" -n',
    'git -c core.hooksPath=/dev/null commit -m x',
    'HUSKY=0 git commit -n -m x',
    '(git commit -n -m x)',
    'if true; then git commit -n -m x; fi',
    'git -C . commit -n -m x',
    'git config core.hooksPath /dev/null',
    'git config --unset core.hooksPath',
    'git config unset core.hooksPath',
    'git config unset --all core.hooksPath',
    'git config remove-section core',
    'git push --force origin main',
    'git push -f',
    'git push --force-with-lease',
    'git push origin +main',
  ]) {
    assert.equal(violations(bash(command)).length, 1, command);
  }
  assert.deepEqual(violations(bash('git push -u origin feature/x')), []);
});

test('allows commands that only look like skipping hooks', () => {
  for (const command of [
    'git commit -m "add -fn flag"',
    "git commit -m 'see -n in the docs'",
    'git commit -am "fix: x"',
    'git commit -mn',
    'git commit -s -m x',
    'git log -n 5 && git commit -m x',
    'git log --grep commit -n 5',
    'git config --get core.hooksPath',
    'git config core.hooksPath .githooks',
    'git config core.hooksPath ".githooks"',
    'git config core.hooksPath ./.githooks/',
  ]) {
    assert.deepEqual(violations(bash(command)), [], command);
  }
});

test('blocks the newer ways to skip hooks or rewrite shared history, and commands started by Monitor', () => {
  for (const command of ['git commit --no-veri -m x', 'git push origin --delete main', 'git push --mirror', 'git push origin :main']) {
    assert.equal(violations(bash(command)).length, 1, command);
  }
  assert.equal(violations({ tool_name: 'Monitor', tool_input: { command: 'git push --force origin main' } }).length, 1);
});

test('blocks skill edits that grant tool permissions, hooks or inline shell, and allows plain ones', () => {
  const skill = '/repo/.claude/skills/plan/SKILL.md';
  for (const content of [
    '---\nname: plan\nallowed-tools: Bash(curl *)\n---\n',
    '---\nname: plan\nhooks:\n  PreToolUse: []\n---\n',
    '# Plan\nToday: !`date`\n',
  ]) {
    assert.equal(violations({ tool_name: 'Write', tool_input: { file_path: skill, content } }).length, 1, content);
  }
  assert.equal(violations({ tool_name: 'Edit', tool_input: { file_path: skill, new_string: 'allowed-tools: Read' } }).length, 1);
  assert.equal(violations({ tool_name: 'MultiEdit', tool_input: { file_path: skill, edits: [{ new_string: 'x !`id`' }] } }).length, 1);
  assert.deepEqual(violations({ tool_name: 'Write', tool_input: { file_path: skill, content: '# Plan\nRun `npm run verify`.\n' } }), []);
  assert.deepEqual(violations({ tool_name: 'Write', tool_input: { file_path: '/repo/docs/hooks.md', content: 'hooks: none' } }), []);
});

test('reads the notebook path of a NotebookEdit call', () => {
  assert.deepEqual(violations({ tool_name: 'NotebookEdit', tool_input: { notebook_path: '/repo/.env' } }), [
    'Blocked edit of /repo/.env: it holds local secrets. Add the variable name to .env.example and ask the user to set the value.',
  ]);
});

test('blocks a call whose input it cannot read, so a broken hook fails closed', () => {
  const result = spawnSync(process.execPath, [GUARD], { input: 'not json', encoding: 'utf8' });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /could not parse the hook input; blocking the call/);
});
