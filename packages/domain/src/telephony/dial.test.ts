import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { normalizeBdPhone } from '../orders/phone.js';
import { dialSearch } from './dial.js';

/** The dial pad's search (D-1075): what was typed, as part of a number or part of a name. */
describe('dialSearch', () => {
  it('asks nothing until there is enough to search with', () => {
    // `+880 1` begins every number there is.
    for (const typed of ['', '  ', '0', '01', '+', '+8', '880', '+880 1', '008801', 'A', ' a ']) {
      expect(dialSearch(typed), typed).toBeNull();
    }
  });

  it('reads a number however it is spelled', () => {
    expect(dialSearch('017-12 34')).toEqual({
      kind: 'digits',
      digits: '0171234',
      prefix: '+880171234',
    });
    expect(dialSearch('+880 1712')).toMatchObject({ digits: '8801712', prefix: '+8801712' });
    expect(dialSearch('008801712')).toMatchObject({ digits: '8801712', prefix: '+8801712' });
    // The last four of a number may begin with zeros, or with the country code's digits.
    expect(dialSearch('0045')).toMatchObject({ kind: 'digits', digits: '0045' });
    expect(dialSearch('8805')).toMatchObject({ kind: 'digits', digits: '8805' });
    expect(dialSearch('1712')).toMatchObject({ digits: '1712', prefix: '+8801712' });
    expect(dialSearch('০১৭১২')).toMatchObject({ digits: '01712', prefix: '+8801712' });
  });

  it('reads anything with a letter as a name, its spaces single', () => {
    expect(dialSearch('  Demo   Buyer ')).toEqual({ kind: 'name', text: 'Demo Buyer' });
    expect(dialSearch('Demo 2')).toEqual({ kind: 'name', text: 'Demo 2' });
  });

  it('finds a number by any three or more of its digits, and by its beginning first', () => {
    const phone = fc
      .tuple(
        fc.constantFrom('3', '4', '5', '6', '7', '8', '9'),
        fc.integer({ min: 0, max: 99999999 }),
      )
      .map(([operator, rest]) => `01${operator}${String(rest).padStart(8, '0')}`);
    fc.assert(
      fc.property(phone, fc.nat(8), fc.integer({ min: 3, max: 11 }), (national, from, length) => {
        const stored = normalizeBdPhone(national);
        const typed = national.slice(from, from + length);
        const search = dialSearch(typed);
        if (search === null) {
          const bare = typed.replace(/^00(?=880)/, '');
          expect(typed.length < 3 || ['880', '8801'].includes(bare), typed).toBe(true);
          return;
        }
        if (search.kind !== 'digits') throw new Error('digits read as a name');
        expect(stored).toContain(search.digits);
        const begun = dialSearch(national.slice(0, length));
        if (begun?.kind === 'digits') expect(stored.startsWith(begun.prefix)).toBe(true);
      }),
    );
  });
});
