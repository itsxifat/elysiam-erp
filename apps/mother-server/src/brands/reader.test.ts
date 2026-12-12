import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { expectedBrandSchema } from './reader.js';

/**
 * What the mother expects a brand's database to hold (D-700's version check). A brand's newest
 * row in `drizzle.__drizzle_migrations` is the migration with the greatest `when` (drizzle stores
 * it as `created_at`), so that is the hash the mother expects, wherever it sits in the journal.
 */
describe('the schema version the mother expects', () => {
  const folder = path.resolve(
    path.dirname(createRequire(import.meta.url).resolve('@elysium/db')),
    '../migrations',
  );
  const journal = JSON.parse(readFileSync(path.join(folder, 'meta/_journal.json'), 'utf8')) as {
    entries: { tag: string; when: number }[];
  };
  const hashOf = (tag: string) =>
    createHash('sha256')
      .update(readFileSync(path.join(folder, `${tag}.sql`)).toString())
      .digest('hex');

  it('counts every migration and expects the hash of the one with the latest `when`', () => {
    const latest = [...journal.entries].sort((a, b) => a.when - b.when).at(-1);
    expect(expectedBrandSchema()).toEqual({
      count: journal.entries.length,
      lastHash: latest === undefined ? null : hashOf(latest.tag),
    });
  });

  it('does not take the journal’s last entry when a merged hotfix kept its earlier `when` (D-1052)', () => {
    const last = journal.entries.at(-1);
    const later = journal.entries.filter((entry) => last !== undefined && entry.when > last.when);
    // Today `0185_hero_tablet_image` is last with the `when` it was deployed with, before M58's.
    if (later.length === 0) return;
    expect(expectedBrandSchema().lastHash).not.toBe(hashOf(last?.tag ?? ''));
  });
});
