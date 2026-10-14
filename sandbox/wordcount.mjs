#!/usr/bin/env node
// Prints "lines words chars" for a file, like `wc`.
// Usage: node sandbox/wordcount.mjs <file>

import { readFile } from 'node:fs/promises';

const filePath = process.argv[2];

if (!filePath) {
  console.error('Usage: node sandbox/wordcount.mjs <file>');
  process.exit(1);
}

let content;
try {
  content = await readFile(filePath, 'utf8');
} catch (err) {
  const reason = err.code === 'ENOENT' ? 'file not found' : `cannot read file (${err.code ?? err.message})`;
  console.error(`Error: ${reason}: ${filePath}`);
  process.exit(1);
}

const lines = content.split('\n').length - 1;
const trimmed = content.trim();
const words = trimmed === '' ? 0 : trimmed.split(/\s+/).length;
const chars = Array.from(content).length;

console.log(`${lines} ${words} ${chars}`);
