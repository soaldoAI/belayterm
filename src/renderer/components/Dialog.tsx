/**
 * The modal shell both dialogs sit in.
 *
 * Built on the native `<dialog>` element rather than a hand-rolled overlay, because
 * `showModal()` already gives us the four things a hand-rolled one gets wrong: focus is
 * trapped inside while it is open, focus returns to whatever opened it when it closes,
 * Escape fires `cancel`, and everything behind it becomes inert to clicks and to assistive
 * tech. None of that is worth reimplementing, and the close dialog in particular is the one
 * piece of UI that must not misbehave.
 */

import { useEffect, useId, useRef, useState } from 'react';
import type { JSX, ReactNode } from 'react';
import './Dialog.css';

interface DialogProps {
  title: string;
  /** Escape, the backdrop, and Cancel all land here. Must be the non-destructive path. */
  onDismiss: () => void;
  children: ReactNode;
  footer: ReactNode;
  /** For content that is a table rather than a sentence: the Settings page. */
  wide?: boolean;
  /** For the agent tasks board, whose columns need the window's width. */
  board?: boolean;
}

/**
 * Whether this host implements `<dialog>` at all.
 *
 * Chromium 130 — the only browser a packaged build ever runs in — does. jsdom 29 does NOT: it
 * has an `HTMLDialogElement` whose `show`, `showModal` and `close` are all `undefined`
 * (verified 2026-12-21 against this repo's own copy), so renderer tests run on a host where
 * calling `showModal()` is a `TypeError`.
 *
 * That matters beyond tests. A `<dialog>` with no `open` attribute is `display: none`, so the
 * failure mode is not "unstyled dialog", it is "no dialog at all" — and when the dialog in
 * question is holding an unanswered `menu:closeRequest`, that is a window the user can never
 * close. The fallback below keeps it visible and answerable. It loses the focus trap, which
 * is a real downgrade and the reason this is a fallback and not the main path.
 *
 * Read through `Record<string, unknown>` rather than off the typed member, since a `typeof`
 * on `element.showModal` reads as an unbound method reference.
 */
function supportsDialogMethod(element: HTMLDialogElement, method: string): boolean {
  return typeof (element as unknown as Record<string, unknown>)[method] === 'function';
}

export function Dialog({ title, onDismiss, children, footer, wide = false, board = false }: DialogProps): JSX.Element {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [nativeModal, setNativeModal] = useState(true);
  const titleId = useId();

  useEffect(() => {
    const element = dialogRef.current;
    if (element === null) {
      return;
    }
    if (supportsDialogMethod(element, 'showModal')) {
      if (!element.open) {
        element.showModal();
        // showModal focuses the first focusable element, overriding React's autoFocus. A button
        // marked data-autofocus (the safe default) gets focus back.
        element.querySelector<HTMLElement>('[data-autofocus]')?.focus();
      }
    } else {
      setNativeModal(false);
      // The reflected attribute works even where the methods do not.
      element.setAttribute('open', '');
    }
    return () => {
      if (supportsDialogMethod(element, 'close')) {
        if (element.open) {
          element.close();
        }
      } else {
        element.removeAttribute('open');
      }
    };
  }, []);

  return (
    <dialog
      ref={dialogRef}
      className={board ? 'bt-dialog bt-dialog--board' : wide ? 'bt-dialog bt-dialog--wide' : 'bt-dialog'}
      data-native-modal={nativeModal}
      aria-labelledby={titleId}
      /*
       * Only in the fallback: without `showModal` there is no native `cancel` event, and
       * Escape has to keep working because it is one of the three paths that answers a close
       * request. In the native path the `cancel` handler below covers it, and handling it
       * twice would be two answers to one question.
       */
      onKeyDown={
        nativeModal
          ? undefined
          : (event) => {
              if (event.key === 'Escape') {
                event.preventDefault();
                onDismiss();
              }
            }
      }
      onCancel={(event) => {
        // Let React own the open/closed state: close the element by unmounting it, not by
        // letting the browser close it behind our back.
        event.preventDefault();
        onDismiss();
      }}
      onClick={(event) => {
        // A click that lands on the dialog element itself is a click on the backdrop; the
        // card inside stops its own clicks from reaching here.
        if (event.target === dialogRef.current) {
          onDismiss();
        }
      }}
    >
      <div className="bt-dialog__card" onClick={(event) => event.stopPropagation()}>
        <h2 id={titleId} className="bt-dialog__title">
          {title}
        </h2>
        <div className="bt-dialog__body">{children}</div>
        <div className="bt-dialog__footer">{footer}</div>
      </div>
    </dialog>
  );
}
