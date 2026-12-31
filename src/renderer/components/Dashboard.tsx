/**
 * The dashboard (DESIGN §5, RTM F-96; design approved by the owner 2026-12-31): every agent on
 * every connected host as a card, in the column its status puts it in. The rules are board.ts.
 *
 * It never opens, answers or finishes anything by itself: a click opens an agent's window, and
 * Done holds only what the user put there.
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type JSX, type KeyboardEvent, type ReactNode } from 'react';
import { howLong, inColumn, matches, type AgentCard, type Board, type BoardLayout, type Todo } from '../board';
import { titleFrom } from '../../shared/task-brief';
import './Dashboard.css';

interface DashboardProps {
  board: Board;
  todos: readonly Todo[];
  /** The card whose window is open below, if it is one. */
  openKey: string | null;
  layout: BoardLayout;
  now: number;
  onOpen: (card: AgentCard) => void;
  onDone: (card: AgentCard, done: boolean) => void;
  /** Takes a task whose window is gone off the list. */
  onForget: (card: AgentCard) => void;
  onNewTask: () => void;
  onStartTodo: (todo: Todo) => void;
  onRemoveTodo: (todo: Todo) => void;
  onLayout: (layout: BoardLayout) => void;
}

const glyphOf = (card: AgentCard): string =>
  card.failed ? '✕' : card.silent ? '?' : ({ working: '●', 'needs-you': '◆', check: '■', done: '✓' } as const)[card.column];

/** Working is wider while it has cards, and another column with nothing in it is only as wide as its name. */
function columnWidths(counts: readonly number[]): string {
  return counts
    .map((count, i) => (i === 1 ? `minmax(10rem, ${count === 0 ? '1' : '2.4'}fr)` : count === 0 ? 'max-content' : i === 2 || i === 3 ? 'minmax(8.25rem, 1fr)' : 'minmax(7.5rem, 0.8fr)'))
    .join(' ');
}

/** A column's list, and how many of its cards are out of sight. */
function Column({ id, title, count, hot, children }: { id: string; title: string; count: string; hot?: boolean; children: ReactNode }): JSX.Element {
  const list = useRef<HTMLDivElement>(null);
  const [hidden, setHidden] = useState({ above: 0, below: 0 });
  const measure = useCallback(() => {
    const element = list.current;
    if (element === null) return;
    const box = element.getBoundingClientRect();
    const cards = [...element.querySelectorAll('[data-card]')].map((card) => card.getBoundingClientRect());
    const above = cards.filter((card) => card.bottom < box.top + card.height / 2).length;
    const below = cards.filter((card) => card.top > box.bottom - card.height / 2).length;
    setHidden((old) => (old.above === above && old.below === below ? old : { above, below }));
  }, []);
  // After every drawing: cards come and go, and each changes what is in sight.
  useLayoutEffect(measure);
  useEffect(() => {
    if (typeof ResizeObserver === 'undefined' || list.current === null) return;
    const observer = new ResizeObserver(measure);
    observer.observe(list.current);
    return () => observer.disconnect();
  }, [measure]);
  const { above, below } = hidden;
  return (
    <section className="bt-dash__column" data-column={id} data-hot={hot === true} aria-label={`${title}, ${count}`}>
      <h3>
        {title} <span>{count}</span>
      </h3>
      <div ref={list} className="bt-dash__list" onScroll={measure}>
        {children}
      </div>
      {above + below > 0 ? (
        <button
          type="button"
          className="bt-dash__more"
          onClick={() => list.current?.scrollBy({ top: (below > 0 ? 0.8 : -0.8) * list.current.clientHeight })}
        >
          {below > 0 ? `${String(below)} more below` : `${String(above)} more above`}
        </button>
      ) : null}
    </section>
  );
}

/**
 * A card that changed column travels there. On a copy laid over the columns: each column cuts off
 * what leaves it. The real card is in its new place at once, unseen until the copy is there but
 * already clickable, so nothing has to wait for this.
 */
function useTravel(columns: React.RefObject<HTMLDivElement | null>): void {
  const places = useRef(new Map<string, { column: string; box: DOMRect }>());
  const travelling = useRef(new Map<string, () => void>());
  useLayoutEffect(() => {
    const root = columns.current;
    if (root === null) return;
    const before = places.current;
    const next: typeof before = new Map();
    const still = typeof window.matchMedia !== 'function' || window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    for (const card of root.querySelectorAll<HTMLElement>('.bt-dash__column [data-card]')) {
      const key = card.dataset['card'] ?? '';
      const column = card.closest<HTMLElement>('[data-column]')?.dataset['column'] ?? '';
      const box = card.getBoundingClientRect();
      next.set(key, { column, box });
      const was = before.get(key);
      if (still || was === undefined || was.column === column || box.width === 0 || was.box.width === 0) continue;
      // It moved again on its way: one card is never drawn twice.
      travelling.current.get(key)?.();
      const frame = root.getBoundingClientRect();
      const copy = card.cloneNode(true) as HTMLElement;
      copy.removeAttribute('data-card');
      copy.setAttribute('aria-hidden', 'true');
      copy.inert = true;
      copy.classList.add('bt-dash__travelling');
      Object.assign(copy.style, {
        left: `${String(box.left - frame.left)}px`,
        top: `${String(box.top - frame.top)}px`,
        width: `${String(box.width)}px`,
      });
      root.append(copy);
      const travel = copy.animate(
        [{ transform: `translate(${String(was.box.left - box.left)}px, ${String(was.box.top - box.top)}px)` }, { transform: 'none' }],
        { duration: 450, easing: 'cubic-bezier(0.2, 0, 0, 1)' },
      );
      const unseen = card.animate([{ opacity: 0 }, { opacity: 0 }], { duration: 450 });
      const end = (): void => {
        copy.remove();
        unseen.cancel();
        if (travelling.current.get(key) === end) travelling.current.delete(key);
      };
      travelling.current.set(key, end);
      travel.onfinish = travel.oncancel = end;
    }
    places.current = next;
  });
}

/** Arrow keys go to the nearest card that way; Tab leaves the cards. */
function moveAmongCards(event: KeyboardEvent<HTMLDivElement>): void {
  const way = { ArrowUp: [0, -1], ArrowDown: [0, 1], ArrowLeft: [-1, 0], ArrowRight: [1, 0] }[event.key];
  const from = event.target;
  if (way === undefined || !(from instanceof HTMLElement) || !from.classList.contains('bt-dash__open')) return;
  event.preventDefault();
  const [x = 0, y = 0] = way;
  const at = from.getBoundingClientRect();
  let best: HTMLElement | null = null;
  let least = Infinity;
  for (const card of event.currentTarget.querySelectorAll<HTMLElement>('.bt-dash__open:not(:disabled)')) {
    const to = card.getBoundingClientRect();
    const across = to.left - at.left;
    const down = to.top - at.top;
    const forward = x !== 0 ? across * x : down * y;
    const aside = Math.abs(x !== 0 ? down : across);
    if (card === from || forward < 10 || (y !== 0 && aside > 60)) continue;
    const distance = forward + aside * (x !== 0 ? 1 : 0);
    if (distance < least) {
      least = distance;
      best = card;
    }
  }
  best?.focus();
}

export function Dashboard(props: DashboardProps): JSX.Element {
  const { board, todos, now, layout } = props;
  const [find, setFind] = useState('');
  const [idleShown, setIdleShown] = useState(false);
  const [turn, setTurn] = useState(0);
  const columns = useRef<HTMLDivElement>(null);
  useTravel(columns);

  const shown = board.cards.filter((card) => matches(card, find));
  const shownTodos = todos.filter((todo) => matches({ name: titleFrom(todo.brief), project: null, title: todo.brief, place: `${todo.hostId} · ${todo.folder}` }, find));
  const waiting = inColumn(board.cards, 'needs-you');
  const silent = board.cards.filter((card) => card.silent);
  const turnAt = waiting.length === 0 ? 0 : turn % waiting.length;
  const first = waiting[turnAt];

  const draw = (card: AgentCard): JSX.Element => {
    const time = howLong(card.since, now);
    return (
      <article key={card.key} className="bt-dash__card" data-card={card.key} data-state={card.silent ? 'silent' : card.column} data-failed={card.failed} data-open={card.key === props.openKey}>
        <button
          type="button"
          className="bt-dash__open"
          disabled={card.target === null}
          aria-current={card.key === props.openKey ? 'true' : undefined}
          title={card.target === null ? card.place : `${card.place}. Click to open its window.`}
          onClick={() => props.onOpen(card)}
        >
          <span className="bt-dash__line">
            <strong>{card.name}</strong>
            <span className="bt-dash__project">{card.project}</span>
            <span className="bt-dash__time">{time}</span>
          </span>
          {card.title === null ? null : <span className="bt-dash__title">{card.title}</span>}
          <span className="bt-dash__state">
            <span aria-hidden="true">{glyphOf(card)}</span> {card.text}
          </span>
        </button>
        {card.column === 'check' || card.column === 'done' ? (
          <span className="bt-dash__acts">
            <button type="button" onClick={() => props.onDone(card, card.column === 'check')}>
              {card.column === 'check' ? 'Mark done' : 'Move back'}
            </button>
            {card.target === null ? (
              <button type="button" title="Takes it off this list only. Its branch and folder stay on the server." onClick={() => props.onForget(card)}>
                Remove
              </button>
            ) : null}
          </span>
        ) : null}
      </article>
    );
  };

  const working = inColumn(shown, 'working');
  const shownSilent = shown.filter((card) => card.silent);
  const needs = inColumn(shown, 'needs-you');
  const check = inColumn(shown, 'check');
  const done = inColumn(shown, 'done');
  const all = (column: AgentCard['column']): number => inColumn(board.cards, column).length;
  const count = (some: number, total: number): string => (find.trim() === '' ? String(total) : `${String(some)} of ${String(total)}`);
  const none = find.trim() !== '' && shown.length + shownTodos.length === 0;

  return (
    <section className="bt-dash" aria-label="Agents">
      <div className="bt-dash__top">
        <div className="bt-dash__need" data-on={first !== undefined}>
          {first === undefined ? (
            <span className="bt-dash__calm">No agent is asking you anything.</span>
          ) : (
            <>
              <strong className="bt-dash__count">◆ {waiting.length === 1 ? '1 needs you' : `${String(waiting.length)} need you`}</strong>
              <span className="bt-dash__who" title={`${first.name}: ${first.text}`}>
                {first.name}: {first.text}
              </span>
              {waiting.length > 1 ? (
                <button type="button" aria-label="Next one that needs you" onClick={() => setTurn(turnAt + 1)}>
                  {turnAt + 1} of {waiting.length} ›
                </button>
              ) : null}
              <button type="button" onClick={() => props.onOpen(first)}>
                Open
              </button>
            </>
          )}
          {silent.length > 0 ? <span className="bt-dash__silent">? {silent.length} silent</span> : null}
        </div>
        {layout === 'terminal' ? (
          <button type="button" className="bt-dash__show" onClick={() => props.onLayout('both')}>
            Show agents
          </button>
        ) : (
          <>
            <input type="search" className="bt-dash__find" value={find} placeholder="Find an agent" aria-label="Find an agent, task or project" onChange={(event) => setFind(event.target.value)} />
            <button type="button" className="bt-dash__new" onClick={props.onNewTask}>
              New task
            </button>
          </>
        )}
      </div>
      {layout === 'terminal' ? null : (
        <>
          <div
            ref={columns}
            className="bt-dash__columns"
            style={{ gridTemplateColumns: columnWidths([todos.length, all('working') + silent.length, all('needs-you'), all('check'), all('done')]) }}
            onKeyDown={moveAmongCards}
          >
            <Column id="todo" title="To do" count={count(shownTodos.length, todos.length)}>
              {shownTodos.map((todo) => (
                <article key={todo.id} className="bt-dash__card" data-card={todo.id} data-state="todo">
                  <span className="bt-dash__title" title={todo.brief}>
                    {titleFrom(todo.brief)}
                  </span>
                  <span className="bt-dash__project">
                    {todo.hostId} · {todo.folder}
                  </span>
                  <span className="bt-dash__acts">
                    <button type="button" onClick={() => props.onStartTodo(todo)}>
                      Start…
                    </button>
                    <button type="button" aria-label={`Remove: ${titleFrom(todo.brief)}`} onClick={() => props.onRemoveTodo(todo)}>
                      Remove
                    </button>
                  </span>
                </article>
              ))}
            </Column>
            <Column id="working" title="Working" count={count(working.length, all('working'))}>
              <div className="bt-dash__lanes">{working.map(draw)}</div>
              {shownSilent.length > 0 ? (
                <div className="bt-dash__quiet">
                  <h4>Silent {shownSilent.length}: can’t tell if working</h4>
                  {shownSilent.map(draw)}
                </div>
              ) : null}
            </Column>
            <Column id="needs-you" title="Needs you" count={count(needs.length, all('needs-you'))} hot={all('needs-you') > 0}>
              {needs.map(draw)}
            </Column>
            <Column id="check" title="Ready to check" count={count(check.length, all('check'))}>
              {check.map(draw)}
            </Column>
            <Column id="done" title="Done" count={count(done.length, all('done'))}>
              {done.map(draw)}
            </Column>
            {none ? <p className="bt-dash__none">No agent or task matches “{find.trim()}”.</p> : null}
          </div>
          {board.idle.length > 0 || board.unreachable > 0 ? (
            <div className="bt-dash__foot">
              {board.idle.length > 0 ? (
                <button type="button" aria-expanded={idleShown} onClick={() => setIdleShown(!idleShown)}>
                  {idleShown ? '▾' : '▸'} {board.idle.length} idle
                </button>
              ) : null}
              {idleShown ? (
                <span className="bt-dash__idle">
                  {board.idle.map((card) => (
                    <button key={card.key} type="button" title={`${card.place}. Open, and not seen working.`} onClick={() => props.onOpen(card)}>
                      {card.name}
                    </button>
                  ))}
                </span>
              ) : null}
              {board.unreachable > 0 ? (
                <span>
                  {board.unreachable === 1 ? '1 task is' : `${String(board.unreachable)} tasks are`} on a server that is not connected.
                </span>
              ) : null}
            </div>
          ) : null}
        </>
      )}
    </section>
  );
}
