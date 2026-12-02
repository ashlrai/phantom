import assert from 'node:assert/strict';
import { test } from 'node:test';
import { slugify } from '../src/slugify.js';

test('lowercases a single word', () => {
  assert.equal(slugify('Phantom'), 'phantom');
});

test('joins words with one dash', () => {
  assert.equal(slugify('Hello, World!'), 'hello-world');
});

test('drops leading and trailing separators', () => {
  assert.equal(slugify('  Ship it  '), 'ship-it');
});
