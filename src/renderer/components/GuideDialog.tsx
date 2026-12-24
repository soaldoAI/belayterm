/**
 * Help → belayterm Guide (RTM F-57): every feature in plain words, searchable, offline.
 * Help → Keyboard Shortcuts opens it at the shortcuts page.
 *
 * Content is plain text from guide/guide-content.ts, rendered as text: nothing in it is HTML.
 */

import { useMemo, useState } from 'react';
import type { JSX } from 'react';
import { GUIDE_SECTIONS, SHORTCUTS_SECTION, type GuideSection } from '../guide/guide-content';
import { keysText, SHORTCUT_GROUPS } from '../guide/shortcuts';
import { runningOnMac } from '../terminal/clipboard-keys';
import { Dialog } from './Dialog';
import './GuideDialog.css';

interface GuideDialogProps {
  /** The section to open at; the first one when absent. */
  initialSection?: string;
  onClose: () => void;
}

const SHORTCUTS_PAGE: GuideSection = {
  id: SHORTCUTS_SECTION,
  title: 'Keyboard shortcuts',
  keywords: ['keys', 'keyboard', 'hotkeys', 'shortcut', ...SHORTCUT_GROUPS.flatMap((group) => group.shortcuts.map((each) => each.action))],
  blocks: [],
};

const ALL_SECTIONS: readonly GuideSection[] = [...GUIDE_SECTIONS, SHORTCUTS_PAGE];

/** Everything a search looks through, in lower case. */
function searchText(section: GuideSection): string {
  const blocks = section.blocks.map((block) => (block.kind === 'p' ? block.text : block.items.join(' ')));
  return [section.title, ...section.keywords, ...blocks].join(' ').toLowerCase();
}

/** Sections holding every word of the query, in guide order. An empty query matches all. */
export function searchGuide(query: string, sections: readonly GuideSection[] = ALL_SECTIONS): GuideSection[] {
  const words = query.toLowerCase().split(/\s+/).filter((word) => word !== '');
  return sections.filter((section) => {
    const text = searchText(section);
    return words.every((word) => text.includes(word));
  });
}

function ShortcutsPage({ isMac }: { isMac: boolean }): JSX.Element {
  return (
    <>
      {SHORTCUT_GROUPS.map((group) => (
        <section key={group.title} className="bt-guide__group">
          <h4 className="bt-guide__subheading">{group.title}</h4>
          <table className="bt-guide__keys">
            <tbody>
              {group.shortcuts.map((shortcut) => {
                const keys = isMac ? shortcut.keys.mac : shortcut.keys.other;
                return keys === null ? null : (
                  <tr key={shortcut.action}>
                    <td>{shortcut.action}</td>
                    <td>
                      <kbd>{keysText(keys, isMac)}</kbd>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </section>
      ))}
    </>
  );
}

export function GuideDialog({ initialSection, onClose }: GuideDialogProps): JSX.Element {
  const isMac = runningOnMac(navigator.userAgent);
  const [query, setQuery] = useState('');
  const [chosen, setChosen] = useState(initialSection ?? ALL_SECTIONS[0]?.id ?? '');
  const matches = useMemo(() => searchGuide(query), [query]);
  // The chosen page while it matches the search; otherwise the first page that does.
  const current = matches.find((section) => section.id === chosen) ?? matches[0];

  return (
    <Dialog
      title="belayterm Guide"
      wide
      onDismiss={onClose}
      footer={
        <button type="button" className="bt-button bt-button--primary" onClick={onClose} data-autofocus>
          Done
        </button>
      }
    >
      <div className="bt-guide">
        <nav className="bt-guide__nav" aria-label="Guide topics">
          <input
            type="search"
            className="bt-guide__search"
            placeholder="Search the guide"
            aria-label="Search the guide"
            value={query}
            spellCheck={false}
            onChange={(event) => setQuery(event.currentTarget.value)}
          />
          <ul className="bt-guide__topics">
            {matches.map((section) => (
              <li key={section.id}>
                <button
                  type="button"
                  className="bt-guide__topic"
                  data-section={section.id}
                  aria-current={section.id === current?.id ? 'page' : undefined}
                  onClick={() => setChosen(section.id)}
                >
                  {section.title}
                </button>
              </li>
            ))}
          </ul>
          {matches.length === 0 ? <p className="bt-guide__none">Nothing in the guide matches “{query.trim()}”.</p> : null}
        </nav>
        <article className="bt-guide__page" aria-live="polite" data-section={current?.id}>
          {current === undefined ? null : (
            <>
              <h3 className="bt-guide__heading">{current.title}</h3>
              {current.id === SHORTCUTS_SECTION ? <ShortcutsPage isMac={isMac} /> : null}
              {current.blocks.map((block, index) =>
                block.kind === 'p' ? (
                  <p key={index}>{block.text}</p>
                ) : (
                  <ul key={index} className="bt-guide__list">
                    {block.items.map((item) => (
                      <li key={item}>{item}</li>
                    ))}
                  </ul>
                ),
              )}
            </>
          )}
        </article>
      </div>
    </Dialog>
  );
}
