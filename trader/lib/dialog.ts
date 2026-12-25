/** Keyboard focus inside a dialog, without the DOM (dialog.test.ts). */

/**
 * Tab in a dialog with `count` controls while control `at` has the focus (-1:
 * none of them, e.g. the dialog itself): the control to focus instead of the
 * browser's own choice, or null when that stays inside.
 */
export function trapFocus(count: number, at: number, back: boolean): number | null {
  if (count === 0) return null;
  if (back) return at <= 0 ? count - 1 : null;
  return at === -1 || at === count - 1 ? 0 : null;
}
