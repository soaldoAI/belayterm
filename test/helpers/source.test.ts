/**
 * Tests for the source scanners in ./source.ts.
 *
 * The security-posture assertions are only as trustworthy as the parser underneath them: a
 * scanner that quietly returned "no webPreferences found" would turn a hard security assertion
 * into a no-op. These cases pin the sharp edges — `//` inside a string, nested objects, method
 * shorthand — against hand-written samples, which is legitimate here because the subject under
 * test *is* string handling.
 */
import { describe, expect, it } from 'vitest';

import {
  objectLiteralAfter,
  objectLiteralsFor,
  setsProperty,
  stringLiterals,
  stripComments,
  resolveObjectArgument,
  splitTopLevelArguments,
  topLevelKeys,
} from './source';

describe('stripComments', () => {
  it('removes line and block comments', () => {
    expect(stripComments('const a = 1; // nope\nconst b = 2;')).toBe('const a = 1; \nconst b = 2;');
    expect(stripComments('a/* b\nc */d')).toBe('a\nd');
  });

  it('does not eat a URL inside a string literal', () => {
    const source = `const csp = "default-src 'self'; connect-src https://example.com";`;
    expect(stripComments(source)).toBe(source);
  });

  it('preserves line numbering', () => {
    const source = '// one\n/* two\nthree */\nfour';
    expect(stripComments(source).split('\n')).toHaveLength(4);
  });
});

describe('objectLiteralAfter / objectLiteralsFor', () => {
  it('extracts a nested object literal', () => {
    const source = 'new BrowserWindow({ webPreferences: { sandbox: true, extra: { a: 1 } } })';
    const literals = objectLiteralsFor(source, 'webPreferences');
    expect(literals).toHaveLength(1);
    expect(literals[0]).toBe('{ sandbox: true, extra: { a: 1 } }');
  });

  it('is not fooled by a brace inside a string', () => {
    const source = 'const o = { label: "}", sandbox: true };';
    expect(objectLiteralsFor(source, 'o')[0]).toBe('{ label: "}", sandbox: true }');
  });

  it('returns null when the value is not an inline object literal', () => {
    const index = 'const x = { webPreferences: basePreferences };'.indexOf('webPreferences');
    expect(
      objectLiteralAfter('const x = { webPreferences: basePreferences };', index + 'webPreferences'.length),
    ).toBeNull();
  });
});

describe('setsProperty', () => {
  it('matches only a literal true/false', () => {
    expect(setsProperty('{ sandbox : true }', 'sandbox', 'true')).toBe(true);
    expect(setsProperty('{ sandbox: isPackaged }', 'sandbox', 'true')).toBe(false);
    expect(setsProperty('{ nodeIntegration: false }', 'nodeIntegration', 'false')).toBe(true);
  });
});

describe('topLevelKeys', () => {
  it('reads shorthand, method shorthand and nested objects', () => {
    const literal = `{
      getInfo: () => ipcRenderer.invoke('app:getInfo'),
      openExternal(url) { return ipcRenderer.invoke('app:openExternal', url); },
      window: { minimize: () => {}, maximize: () => {}, close: () => {} },
    }`;
    expect(topLevelKeys(literal)).toEqual(['getInfo', 'openExternal', 'window']);
  });

  it('reads quoted keys', () => {
    expect(topLevelKeys(`{ 'a': 1, "b": 2 }`)).toEqual(['a', 'b']);
  });
});

describe('stringLiterals', () => {
  it('collects every quoted literal', () => {
    expect(stringLiterals(`invoke('app:getInfo'); send("window:close");`)).toEqual([
      'app:getInfo',
      'window:close',
    ]);
  });
});

describe('splitTopLevelArguments / resolveObjectArgument', () => {
  it('splits only on top-level commas', () => {
    expect(splitTopLevelArguments(`'belayterm', { a: 1, b: [2, 3] }`)).toEqual([
      `'belayterm'`,
      '{ a: 1, b: [2, 3] }',
    ]);
  });

  it('follows an identifier back to its declaration', () => {
    const code = `const api: Surface = { getInfo: () => 1 };\ncontextBridge.exposeInMainWorld('belayterm', api);`;
    expect(resolveObjectArgument(code, 'api')).toBe('{ getInfo: () => 1 }');
  });

  it('returns null for something it cannot resolve', () => {
    expect(resolveObjectArgument('const x = 1;', 'buildApi()')).toBeNull();
  });
});
