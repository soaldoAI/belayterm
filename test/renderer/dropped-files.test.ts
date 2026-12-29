/** Which dropped files are sent to the server (RTM F-22g). */
import { describe, expect, it } from 'vitest';
import { MAX_DROPPED_BYTES, MAX_DROPPED_PICTURES, carriesFiles, planDrop } from '../../src/renderer/terminal/dropped-files';

const file = (type: string, size = 100) => ({ type, size });

describe('a drop onto a session', () => {
  it('sends PNG and JPEG pictures, in order, with nothing to say', () => {
    const files = [file('image/png'), file('image/jpeg')];
    expect(planDrop(files)).toEqual({ send: files, note: null });
  });

  it('sends nothing, and says why, when no picture was dropped', () => {
    for (const files of [[], [file('text/plain')], [file('image/gif')], [file('image/svg+xml')], [file('')]]) {
      expect(planDrop(files)).toEqual({ send: [], note: 'Only pictures (PNG or JPEG) can be dropped into a session.' });
    }
  });

  it('sends only the pictures from a mixed drop, and says so', () => {
    const picture = file('image/png');
    expect(planDrop([file('application/pdf'), picture])).toEqual({ send: [picture], note: 'Dropped: only the pictures were used.' });
  });

  it('leaves out an empty picture, or one over 25 MB, and says so', () => {
    const ok = file('image/png');
    expect(planDrop([file('image/png', MAX_DROPPED_BYTES + 1), ok])).toEqual({ send: [ok], note: 'Dropped: a picture over 25 MB was left out.' });
    expect(planDrop([file('image/png', 0)]).send).toEqual([]);
    expect(planDrop([file('image/png', MAX_DROPPED_BYTES)]).send).toHaveLength(1);
  });

  it(`sends at most ${String(MAX_DROPPED_PICTURES)} at a time, and says so`, () => {
    const many = Array.from({ length: MAX_DROPPED_PICTURES + 2 }, () => file('image/png'));
    const plan = planDrop(many);
    expect(plan.send).toEqual(many.slice(0, MAX_DROPPED_PICTURES));
    expect(plan.note).toBe(`Dropped: only the first ${String(MAX_DROPPED_PICTURES)} were used.`);
  });

  it('takes over a drag only when it carries files', () => {
    expect(carriesFiles(['Files'])).toBe(true);
    expect(carriesFiles(['text/plain', 'Files'])).toBe(true);
    expect(carriesFiles(['text/plain'])).toBe(false);
    expect(carriesFiles([])).toBe(false);
    expect(carriesFiles(null)).toBe(false);
    expect(carriesFiles(undefined)).toBe(false);
  });
});
