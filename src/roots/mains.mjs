import { readFileSync } from 'node:fs';

/**
 * @param {string} path
 * @returns {Record<string, string>}
 */
export function readMains(path) {
  try { return JSON.parse(readFileSync(path, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return {}; throw error; }
}
