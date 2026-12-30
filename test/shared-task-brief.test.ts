// RTM F-87: what may reach an agent as its first instructions, and the names made from it.
import { describe, expect, it } from 'vitest';
import { briefProblem, isTaskBrief, MAX_BRIEF_BYTES, nameFrom, tidyBrief, titleFrom } from '@shared/task-brief';
import { parseSessionName } from '../src/main/tmux/commands';

describe('briefProblem', () => {
  it.each([
    ['', 'empty'],
    // An agent would read these as options: some switch its permission questions off.
    ['--dangerously-skip-permissions do it', 'dash'],
    ['-p hello there', 'dash'],
    // And these as its own commands.
    ['update', 'one-word'],
    ['mcp', 'one-word'],
    ['hello \u202Ereversed', 'hidden'],
    ['hello \u{E0041}\u{E0042} tag letters', 'hidden'],
    ['ring \u0007 the bell', 'hidden'],
    ['escape \u001b[2J here', 'hidden'],
    [`a ${'b'.repeat(MAX_BRIEF_BYTES)}`, 'too-long'],
    // Counted in bytes, as tmux counts.
    [`a ${'\u4e2d'.repeat(Math.ceil(MAX_BRIEF_BYTES / 3))}`, 'too-long'],
  ])('refuses brief %# as $1', (brief, problem) => {
    expect(briefProblem(brief)).toBe(problem);
    expect(isTaskBrief(brief)).toBe(false);
  });

  it.each(['Fix it now', 'Line one\nline two', "Say \"hi\" to $HOME; `ls` 'x'", '\u4fee\u6b63\u6e2c\u8a66', 'Add a \u{1F469}\u200D\u{1F4BB} emoji'])('takes %j', (brief) => {
    expect(briefProblem(brief)).toBeNull();
    expect(isTaskBrief(brief)).toBe(true);
  });

  it('tidies what pasting leaves behind, and refuses text that was not tidied', () => {
    expect(tidyBrief('  one\r\n\ttwo\u200B\uFEFF \n')).toBe('one\n  two');
    expect(isTaskBrief('one two ')).toBe(false);
    // Tidying cannot be what lets a dash in.
    expect(briefProblem(tidyBrief(' \u200B--yolo please'))).toBe('dash');
  });
});

describe('names', () => {
  it.each([
    ['Add VAT to the cart total, using the rate from settings. Update the tests.', 'Add VAT to the cart total, using the rate from settings'],
    ['Fix it now', 'Fix it now'],
    ['First line\nsecond', 'First line'],
  ])('titles %j as %j', (brief, title) => {
    expect(titleFrom(brief)).toBe(title);
  });

  it('cuts a long title at a word', () => {
    const title = titleFrom('word '.repeat(40).trim());
    expect([...title].length).toBeLessThanOrEqual(60);
    expect(title).toMatch(/word…$/);
  });

  it.each([
    ['Add VAT to the cart total', 'add-vat-to-the-cart-total'],
    ['Résumé: café', 'resume-cafe'],
    ['../../etc; rm -rf ~', 'etc-rm-rf'],
    ['\u4fee\u6b63', 'task'],
    ['x'.repeat(70), 'x'.repeat(32)],
    ['-flag', 'flag'],
    ["Don't touch it", 'dont-touch-it'],
  ])('names %j %j, always a name tmux and git take', (title, name) => {
    expect(nameFrom(title)).toBe(name);
    expect(parseSessionName(nameFrom(title))).toBe(name);
  });
});
