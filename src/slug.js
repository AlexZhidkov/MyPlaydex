/**
 * Creates a clean snake_case slug from a string.
 *
 * @param {string} str
 * @returns {string}
 */
export function slugify(str = '') {
  return String(str)
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
}
