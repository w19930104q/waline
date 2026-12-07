import { describe, expect, it } from 'vitest';

import { createContentPolicy } from '../src/utils/content-policy.js';

describe('content policy', () => {
  it('matches literal words verbatim, never as regular expressions', () => {
    const policy = createContentPolicy(['C++', '[test]', 'a.b']);

    expect(policy.errors).toStrictEqual([]);
    expect(policy.check('I like C++')).toMatchObject({ pattern: 'C++', match: 'C++' });
    expect(policy.check('literal [test] here')).toMatchObject({ pattern: '[test]' });
    expect(policy.check('a.b')).toMatchObject({ pattern: 'a.b', match: 'a.b' });
    // None of these would be valid or literal regular expression matches.
    expect(policy.check('I like C')).toBeUndefined();
    expect(policy.check('axb')).toBeUndefined();
    expect(policy.check('test')).toBeUndefined();
  });

  it('compiles explicit /pattern/flags entries as expressions', () => {
    const policy = createContentPolicy(['/b(a|@)d/', '/^x+$/i']);

    expect(policy.check('so b@d')).toMatchObject({ pattern: '/b(a|@)d/', match: 'b@d' });
    expect(policy.check('XX')).toMatchObject({ pattern: '/^x+$/i', match: 'XX' });
    expect(policy.check('good')).toBeUndefined();
  });

  it('reports invalid expressions without blocking the remaining policy', () => {
    const policy = createContentPolicy(['/[unclosed/', 'spam']);

    expect(policy.errors).toHaveLength(1);
    expect(policy.errors[0].entry).toBe('/[unclosed/');
    expect(policy.check('spam message')).toMatchObject({ pattern: 'spam' });
    expect(policy.check('perfectly fine')).toBeUndefined();
  });

  it('ignores empty entries and keeps a stable version per entry set', () => {
    const empty = createContentPolicy([]);
    const first = createContentPolicy([' one ', '', 'two']);
    const second = createContentPolicy(['one', 'two']);

    expect(empty.check('anything')).toBeUndefined();
    expect(first.version).toBe(second.version);
    expect(first.version).not.toBe(createContentPolicy(['one', 'three']).version);
    expect(first.check('say two')).toMatchObject({ policyVersion: first.version });
  });
});
