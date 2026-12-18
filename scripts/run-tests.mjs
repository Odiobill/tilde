import { spawnSync } from 'node:child_process';
import { globSync } from 'node:fs';

const patterns = [
  'packages/*/dist/**/*.test.js',
  'apps/*/dist/**/*.test.js',
  'scripts/*.test.mjs',
];

const files = Array.from(new Set(patterns.flatMap((pattern) => globSync(pattern)))).sort();

if (files.length === 0) {
  console.error('No test files found.');
  process.exit(1);
}

const result = spawnSync(process.execPath, ['--test', ...files], {
  stdio: 'inherit',
});

if (result.error) {
  console.error(result.error);
  process.exit(1);
}

process.exit(result.status ?? 1);
