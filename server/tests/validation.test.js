const {
  validateScript, validateName, isPlainObject, isTrustedProxyAddr, clientIp, ROOM_CODE_RE,
} = require('../app');
const { TEAM_COMPOSITION, shuffle, buildAssignments } = require('../gameLogic');

const char = (over = {}) => ({ id: 'washerwoman', name: 'Washerwoman', team: 'townsfolk', ...over });
const script = (over = {}) => ({ scriptName: 'Test', characters: [char()], ...over });

describe('isPlainObject', () => {
  class Foo {}
  test.each([
    ['literal', {}, true],
    ['with props', { a: 1 }, true],
    ['null-prototype', Object.create(null), true],
    ['array', [], false],
    ['null', null, false],
    ['undefined', undefined, false],
    ['class instance', new Foo(), false],
    ['Date', new Date(), false],
    ['Map', new Map(), false],
    ['string', 'x', false],
    ['number', 1, false],
    ['boolean', true, false],
    ['function', () => {}, false],
  ])('%s -> %s', (_label, value, expected) => {
    expect(isPlainObject(value)).toBe(expected);
  });
});

describe('validateScript', () => {
  test('accepts a minimal valid script', () => {
    expect(validateScript(script())).toEqual({ script: { scriptName: 'Test', characters: [char()] } });
  });

  test('defaults scriptName when undefined', () => {
    const r = validateScript({ characters: [] });
    expect(r.script.scriptName).toBe('Custom Script');
  });

  test('accepts empty characters array', () => {
    expect(validateScript({ characters: [] }).script.characters).toEqual([]);
  });

  test.each([null, undefined, [], 'x', 5, new Date()])('rejects non-plain-object %p', (v) => {
    expect(validateScript(v).error).toBeDefined();
  });

  test('scriptName length boundary: 60 ok, 61 rejected, empty ok', () => {
    expect(validateScript(script({ scriptName: 'a'.repeat(60) })).script).toBeDefined();
    expect(validateScript(script({ scriptName: 'a'.repeat(61) })).error).toBeDefined();
    expect(validateScript(script({ scriptName: '' })).script.scriptName).toBe('');
  });

  test.each([5, null, {}, [], true])('rejects non-string scriptName %p', (v) => {
    expect(validateScript(script({ scriptName: v })).error).toBe('Invalid script name.');
  });

  test.each([undefined, null, 'abc', {}, 5])('rejects non-array characters %p', (v) => {
    expect(validateScript({ characters: v }).error).toBeDefined();
  });

  test('character count boundary: 100 ok, 101 rejected', () => {
    const mk = (n) => Array.from({ length: n }, (_, i) => char({ id: `c${i}` }));
    expect(validateScript({ characters: mk(100) }).script.characters).toHaveLength(100);
    expect(validateScript({ characters: mk(101) }).error).toBeDefined();
  });

  test('rejects non-plain-object character entries', () => {
    for (const c of [null, 'x', 5, [], new Date()]) {
      expect(validateScript({ characters: [c] }).error).toBe('Invalid character in script.');
    }
  });

  test('character id boundary: 50 ok, 51 rejected', () => {
    expect(validateScript({ characters: [char({ id: 'a'.repeat(50) })] }).script).toBeDefined();
    expect(validateScript({ characters: [char({ id: 'a'.repeat(51) })] }).error).toBe('Invalid character id.');
  });

  test.each(['', 'has space', 'a/b', 'a.b', 'é', '<script>', 'a\n', '../x'])('rejects bad id %j', (id) => {
    expect(validateScript({ characters: [char({ id })] }).error).toBe('Invalid character id.');
  });

  test.each(['abc', 'A-B_c9', '123', '_', '-'])('accepts id %j', (id) => {
    expect(validateScript({ characters: [char({ id })] }).script).toBeDefined();
  });

  test.each([undefined, null, 5, {}, []])('rejects non-string id %p', (id) => {
    expect(validateScript({ characters: [char({ id })] }).error).toBe('Invalid character id.');
  });

  test('character name boundary: 60 ok, 61 rejected, empty ok', () => {
    expect(validateScript({ characters: [char({ name: 'n'.repeat(60) })] }).script).toBeDefined();
    expect(validateScript({ characters: [char({ name: 'n'.repeat(61) })] }).error).toBe('Invalid character name.');
    expect(validateScript({ characters: [char({ name: '' })] }).script).toBeDefined();
  });

  test.each([undefined, null, 5, {}])('rejects non-string name %p', (name) => {
    expect(validateScript({ characters: [char({ name })] }).error).toBe('Invalid character name.');
  });

  test.each(['townsfolk', 'outsider', 'minion', 'demon', 'traveller', 'fabled', 'loric', 'Unknown'])(
    'accepts team %s', (team) => {
      expect(validateScript({ characters: [char({ team })] }).script.characters[0].team).toBe(team);
    });

  test.each(['wizard', '', 'Townsfolk', 'unknown', undefined, null, 5, '__proto__'])('rejects team %p', (team) => {
    expect(validateScript({ characters: [char({ team })] }).error).toBe('Invalid character team.');
  });

  test('strips extra fields from characters and script', () => {
    const r = validateScript({
      scriptName: 'S', extra: 1,
      characters: [{ ...char(), ability: 'secret', image: 'x', isEvil: true }],
    });
    expect(Object.keys(r.script)).toEqual(['scriptName', 'characters']);
    expect(Object.keys(r.script.characters[0]).sort()).toEqual(['id', 'name', 'team']);
  });

  test('does not pollute Object.prototype via __proto__/constructor keys', () => {
    const evil = JSON.parse('{"__proto__":{"polluted":true},"constructor":{"prototype":{"polluted2":true}},"characters":[{"id":"a","name":"A","team":"demon","__proto__":{"polluted3":true}}]}');
    const r = validateScript(evil);
    expect(r.script).toBeDefined();
    expect({}.polluted).toBeUndefined();
    expect({}.polluted2).toBeUndefined();
    expect({}.polluted3).toBeUndefined();
    expect(r.script.characters[0].polluted3).toBeUndefined();
  });

  test('does not mutate its input', () => {
    const input = script({ characters: [{ ...char(), extra: 1 }] });
    const snapshot = JSON.parse(JSON.stringify(input));
    validateScript(input);
    expect(input).toEqual(snapshot);
  });

  test('output characters are copies, not the input objects', () => {
    const c = char();
    const r = validateScript({ characters: [c] });
    expect(r.script.characters[0]).not.toBe(c);
  });
});

describe('validateName', () => {
  test('trims surrounding whitespace', () => {
    expect(validateName('  Bob  ')).toEqual({ name: 'Bob' });
  });

  test('length boundaries: 1 and 20 ok, 21 rejected', () => {
    expect(validateName('a').name).toBe('a');
    expect(validateName('a'.repeat(20)).name).toHaveLength(20);
    expect(validateName('a'.repeat(21)).error).toBe('Name must be 1-20 characters.');
  });

  test('length is measured after trimming', () => {
    expect(validateName(` ${'a'.repeat(20)} `).name).toHaveLength(20);
  });

  test.each(['', '   ', '\t', ' \n '])('rejects empty/whitespace-only %j', (n) => {
    expect(validateName(n).error).toBe('Name must be 1-20 characters.');
  });

  test.each(['a\nb', 'a\tb', 'a\u0000b', 'a\u007fb', 'a\u001fb', 'a\rb'])('rejects interior control chars %j', (n) => {
    expect(validateName(n).error).toBe('Invalid name.');
  });

  test('leading/trailing control whitespace is trimmed, not rejected', () => {
    expect(validateName('\nBob\t')).toEqual({ name: 'Bob' });
  });

  test('accepts unicode names', () => {
    expect(validateName('José Müller').name).toBe('José Müller');
    expect(validateName('日本語').name).toBe('日本語');
  });

  test('emoji count by UTF-16 code units (each astral emoji = 2)', () => {
    expect(validateName('😀'.repeat(10)).name).toBe('😀'.repeat(10)); // 20 units
    expect(validateName('😀'.repeat(11)).error).toBe('Name must be 1-20 characters.'); // 22 units
    expect(validateName('😀').name).toBe('😀');
  });

  test.each([undefined, null, 5, {}, [], ['a'], true])('rejects non-string %p', (n) => {
    expect(validateName(n).error).toBe('Invalid name.');
  });
});

describe('ROOM_CODE_RE', () => {
  test.each(['ABCDE', 'ZZZZZ', '22222', '99999', 'A2B3C'])('accepts %s', (c) => {
    expect(ROOM_CODE_RE.test(c)).toBe(true);
  });

  test.each(['abcde', 'ABCD', 'ABCDEF', '', 'ABC-E', 'ABCD ', ' ABCD', 'ABCDE\n', '01234', 'A1CDE', 'ABCD0'])(
    'rejects %j', (c) => {
      expect(ROOM_CODE_RE.test(c)).toBe(false);
    });

  test('rejects 0 and 1 but (documented) allows O and I', () => {
    expect(ROOM_CODE_RE.test('AAAA0')).toBe(false);
    expect(ROOM_CODE_RE.test('AAAA1')).toBe(false);
    expect(ROOM_CODE_RE.test('OOOOO')).toBe(true);
    expect(ROOM_CODE_RE.test('IIIII')).toBe(true);
  });
});

describe('shuffle (extra)', () => {
  test('returns a permutation and leaves input untouched', () => {
    const input = Array.from({ length: 50 }, (_, i) => i);
    const copy = [...input];
    const out = shuffle(input);
    expect(input).toEqual(copy);
    expect(out).not.toBe(input);
    expect([...out].sort((a, b) => a - b)).toEqual(copy);
  });

  test('handles empty and single-element arrays', () => {
    expect(shuffle([])).toEqual([]);
    expect(shuffle([1])).toEqual([1]);
  });
});

describe('buildAssignments (extra)', () => {
  const bigScript = [];
  for (const [team, n] of [['townsfolk', 14], ['outsider', 5], ['minion', 5], ['demon', 4], ['traveller', 6]]) {
    for (let i = 0; i < n; i++) bigScript.push({ id: `${team}${i}`, name: `${team}${i}`, team });
  }

  test.each(Array.from({ length: 16 }, (_, i) => i + 5))('%d players: no character assigned twice', (n) => {
    const ids = Array.from({ length: n }, (_, i) => `p${i}`);
    const { assignments, error } = buildAssignments(ids, bigScript);
    expect(error).toBeNull();
    const charIds = assignments.map(a => a.character.id);
    expect(new Set(charIds).size).toBe(n);
  });

  test('over many runs every character of a needed team can appear', () => {
    const ids = Array.from({ length: 15 }, (_, i) => `p${i}`);
    const seen = new Set();
    for (let run = 0; run < 300; run++) {
      for (const a of buildAssignments(ids, bigScript).assignments) seen.add(a.character.id);
    }
    // Needed teams at 15p: townsfolk, outsider, minion, demon (travellers not used).
    // Worst case (demon: 1 of 4 per run) has miss probability (3/4)^300 ~ 1e-37.
    const needed = bigScript.filter(c => c.team !== 'traveller');
    for (const c of needed) expect(seen.has(c.id)).toBe(true);
    for (const c of bigScript.filter(c => c.team === 'traveller')) expect(seen.has(c.id)).toBe(false);
  });

  test('over many 20-player runs every traveller can appear', () => {
    const ids = Array.from({ length: 20 }, (_, i) => `p${i}`);
    const seen = new Set();
    for (let run = 0; run < 300; run++) {
      for (const a of buildAssignments(ids, bigScript).assignments) seen.add(a.character.id);
    }
    for (const c of bigScript.filter(c => c.team === 'traveller')) expect(seen.has(c.id)).toBe(true);
  });

  test('TEAM_COMPOSITION is unchanged by buildAssignments', () => {
    const before = JSON.stringify(TEAM_COMPOSITION);
    buildAssignments(Array.from({ length: 18 }, (_, i) => `p${i}`), bigScript);
    expect(JSON.stringify(TEAM_COMPOSITION)).toBe(before);
  });
});

describe('hardening validators', () => {
  test('duplicate character ids rejected', () => {
    const r = validateScript({ characters: [
      { id: 'a', name: 'A', team: 'townsfolk' }, { id: 'a', name: 'A2', team: 'minion' },
    ] });
    expect(r.error).toBe('Duplicate character in script.');
  });

  test.each(['a\u200bb', 'a\u202eb', 'a\u2028b', 'a\u2029b', 'a\ufeffb'])('rejects invisible/format chars %j', (n) => {
    expect(validateName(n).error).toBe('Invalid name.');
  });

  test.each([
    ['127.0.0.1', true], ['127.5.6.7', true], ['::1', true], ['::ffff:127.0.0.1', true],
    ['10.1.2.3', true], ['172.16.0.1', true], ['172.31.255.255', true], ['172.18.0.1', true],
    ['192.168.1.5', true], ['169.254.1.1', true], ['::ffff:172.18.0.1', true], ['::ffff:ac12:1', true],
    ['fc00::1', true], ['fd12:3456::1', true], ['fe80::1', true], ['fe80::1%eth0', true],
    ['172.15.0.1', false], ['172.32.0.1', false], ['8.8.8.8', false], ['198.18.0.1', false],
    ['::ffff:8.8.8.8', false], ['2001:db8::1', false], ['::', false], ['fec0::1', false],
    ['', false], [undefined, false], ['not-an-ip', false],
  ])('isTrustedProxyAddr(%j) = %s', (addr, expected) => {
    expect(isTrustedProxyAddr(addr)).toBe(expected);
  });
});

describe('clientIp', () => {
  const h = (address, xff) => ({ address, headers: xff === undefined ? {} : { 'x-forwarded-for': xff } });
  test('trusted peer uses last XFF hop', () => {
    expect(clientIp(h('172.18.0.1', '6.6.6.6, 9.9.9.9'))).toBe('9.9.9.9');
    expect(clientIp(h('::ffff:127.0.0.1', '9.9.9.9'))).toBe('9.9.9.9');
  });
  test('public peer ignores XFF', () => {
    expect(clientIp(h('203.0.113.7', '9.9.9.9'))).toBe('203.0.113.7');
  });
  test('trusted peer without XFF, or missing address', () => {
    expect(clientIp(h('127.0.0.1'))).toBe('127.0.0.1');
    expect(clientIp(h('127.0.0.1', ' , '))).toBe('127.0.0.1');
    expect(clientIp({ headers: {} })).toBe('unknown');
  });
});
