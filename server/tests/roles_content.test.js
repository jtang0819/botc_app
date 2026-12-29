/**
 * roles.json gets no more official text (spec R14, decision botc_app-game-content).
 *
 * The baseline maps each character id to a SHA-256 of all its text. A failure means a character
 * or some text was added, removed or edited. Changing the baseline needs an owner decision,
 * cited in the PR.
 */
const crypto = require('crypto');
const roles = require('../../client/src/roles.json');
const baseline = require('./fixtures/roles-baseline.json');

// Every string in a value, at any depth, with the path to it. Keys are sorted, so reformatting
// or reordering fields does not matter, while moving text to another field does.
function textFields(value, at = '') {
  if (typeof value === 'string') return [[at, value]];
  if (value === null || typeof value !== 'object') return [];
  return Object.keys(value).sort().flatMap(key => textFields(value[key], `${at}/${key}`));
}

const hashText = role => crypto.createHash('sha256').update(JSON.stringify(textFields(role))).digest('hex');

describe('roles.json content baseline', () => {
  test('the character ids match the baseline', () => {
    expect(roles.map(r => r.id).sort()).toEqual(Object.keys(baseline).sort());
  });

  test('the text of every character matches the baseline', () => {
    const changed = roles.filter(r => hashText(r) !== baseline[r.id]).map(r => r.id);
    expect(changed).toEqual([]);
  });

  test('the hash covers every text field, including nested ones', () => {
    const role = { id: 'x', ability: 'a', reminders: ['b'], special: [{ name: 'c' }], setup: true };
    const variants = [
      role,
      { ...role, ability: 'A' },
      { ...role, reminders: ['B'] },
      { ...role, special: [{ name: 'C' }] },
      { ...role, flavor: 'new' },
      { id: 'x', flavor: 'a', reminders: ['b'], special: [{ name: 'c' }], setup: true },
    ];
    expect(new Set(variants.map(hashText)).size).toBe(variants.length);
  });
});
