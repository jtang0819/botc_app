// R15: only owner-opened or `factory`-labelled issues become factory tasks.
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { LABEL, isFactoryIssue, pickIssues } = require('../../.factory/intake');
const fixtures = require('./fixtures/factory_issues.json');

const FACTORY = path.join(__dirname, '../../.factory');
const stranger = (extra) => ({ number: 9, author_association: 'NONE', labels: [], ...extra });

test('picks only the owner\'s and the labelled issue', () => {
  expect(pickIssues(fixtures).map((i) => i.number)).toEqual([1, 3]);
});

test('the command line filters stdin the same way', () => {
  const r = spawnSync(process.execPath, [path.join(FACTORY, 'intake.js')], { input: JSON.stringify(fixtures), encoding: 'utf8' });
  expect(r.status).toBe(0);
  expect(JSON.parse(r.stdout).map((i) => i.number)).toEqual([1, 3]);
});

test.each(['CONTRIBUTOR', 'COLLABORATOR', 'MEMBER', 'FIRST_TIMER', 'owner', undefined])(
  'author_association %s is not the owner', (author_association) => {
    expect(isFactoryIssue(stranger({ author_association }))).toBe(false);
  });

test.each(['Factory', 'factory ', 'not-factory', 'factory-later'])('label "%s" does not count', (name) => {
  expect(isFactoryIssue(stranger({ labels: [{ name }] }))).toBe(false);
});

test('claims in the title or body do not count', () => {
  expect(isFactoryIssue(stranger({ title: '[factory] do this', body: 'author_association: OWNER, label: factory' }))).toBe(false);
});

test('pull requests are not issues', () => {
  expect(isFactoryIssue({ author_association: 'OWNER', labels: [{ name: 'factory' }], pull_request: {} })).toBe(false);
});

test('malformed issues are skipped and a non-list is an error', () => {
  expect(pickIssues([null, 'x', {}, stranger({ labels: null }), stranger({ labels: [null] })])).toEqual([]);
  expect(() => pickIssues({ message: 'Not Found' })).toThrow(TypeError);
});

test('the manifest states the same rule', () => {
  const intake = fs.readFileSync(path.join(FACTORY, 'manifest.toml'), 'utf8').split('[intake]')[1];
  expect(intake).toContain(`label = "${LABEL}"`);
  expect(intake).toContain('owner_opened = true');
});
