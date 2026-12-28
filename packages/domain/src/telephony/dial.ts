import { asciiDigitsIn } from '../inbox/phones.js';

/**
 * What a person typed into the dial pad (D-1075), read as a search for a customer: part of a
 * number, or part of a name.
 *
 * A number is matched anywhere in the customer's, so the last four digits a buyer reads out find
 * them as well as the first four do; `prefix` is the same digits as the start of a stored number,
 * for putting the customers whose number *begins* so first. The stored form is `+8801712345678`,
 * which holds every spelling a person types (`01712…`, `1712…`, `8801712…`) as it is.
 *
 * Too little to search with is null: three digits or two letters at least, so an empty pad and a
 * first key ask the server nothing, and the start every number shares (`+880 1`) is nothing yet.
 */
export type DialSearch =
  | { readonly kind: 'digits'; readonly digits: string; readonly prefix: string }
  | { readonly kind: 'name'; readonly text: string };

const MIN_DIGITS = 3;
const MIN_LETTERS = 2;
/** How every stored number begins, after the plus. */
const SHARED_START = '8801';

export function dialSearch(typed: string): DialSearch | null {
  const text = asciiDigitsIn(typed).trim();
  const compact = text.replace(/[\s()\-.+‐-―]/g, '');
  if (/^\d+$/.test(compact)) {
    // `00880…`, the way an international number is dialled. Any other `00` is part of a number.
    const digits = compact.replace(/^00(?=880)/, '');
    if (digits.length < MIN_DIGITS || SHARED_START.startsWith(digits)) return null;
    return { kind: 'digits', digits, prefix: storedPrefix(digits) };
  }
  const name = text.replace(/\s+/g, ' ');
  return name.length < MIN_LETTERS ? null : { kind: 'name', text: name };
}

/** These digits as the beginning of a stored number, `+8801…`. */
function storedPrefix(digits: string): string {
  if (digits.startsWith('880')) return `+${digits}`;
  if (digits.startsWith('0')) return `+88${digits}`;
  return `+880${digits}`;
}
