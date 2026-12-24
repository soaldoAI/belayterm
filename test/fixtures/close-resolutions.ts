/**
 * The policy for `window:resolveClose`, as data.
 *
 * This is the channel that makes the detach-vs-kill safeguard real (DESIGN.md §4.3): main closes
 * the window only when the renderer answers on it. A window that closed on a malformed message
 * would be exactly the work-loss bug the safeguard exists to prevent, so the three literals are
 * the whole accepted set and everything else — including near-misses, wrong case and the empty
 * string — is refused.
 *
 * Same discipline as test/fixtures/external-urls.ts, for the same reason: the accepted set is
 * tiny and the rejected set is everything, so the rejected list is where the value is.
 */

export const ACCEPTED_CLOSE_RESOLUTIONS: readonly string[] = ['detach', 'kill', 'cancel'];

export const REJECTED_CLOSE_RESOLUTIONS: readonly unknown[] = [
  // Near-misses: a plausible-looking verb must not close anything.
  'close',
  'destroy',
  'quit',
  'exit',
  'confirm',
  'ok',
  'yes',
  // Case and whitespace. `CloseResolution` is a literal union, not a case-insensitive match.
  'Detach',
  'KILL',
  'cancel ',
  ' detach',
  '',
  '   ',
  // Wrong types. IPC arguments are attacker-controlled and are not necessarily strings.
  undefined,
  null,
  0,
  1,
  true,
  false,
  ['detach'],
  { resolution: 'detach' },
  // A `toString` that would satisfy a sloppy coercion-based check.
  { toString: () => 'detach' },
];
