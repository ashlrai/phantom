import console from 'node:console';
import { readFileSync } from 'node:fs';
import { check } from './diagnose.mjs';
console.log(JSON.stringify(check(JSON.parse(readFileSync(0, 'utf8')))));
