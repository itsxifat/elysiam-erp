import { mkdirSync } from 'node:fs';
import path from 'node:path';

import { expect, test, type Page } from '@playwright/test';

/**
 * The Calls page in a real browser, against a stubbed API.
 *
 * - A call's recording (D-858, D-1074): there is a Play button to press, it asks the API for the
 *   audio, the player has a width a person can use, and the audio really plays. A crowded table
 *   once squeezed the player to nothing, so nobody could hear a single recording.
 * - The dial pad (D-1075): typing, pasting or pressing the keys, customers offered while typing,
 *   and the Call sent for the customer that was picked.
 */
const API = 'http://localhost:3000';
const ORG = '0a000000-0000-4000-8000-000000000001';
const CALL = '0c000000-0000-4000-8000-000000000001';
const SHOTS = path.resolve(import.meta.dirname, '../../../docs/review/calls-stock');

/** Two seconds of a quiet tone: 8 kHz, 16-bit, mono, as Envo keeps a call. */
function tone(): Buffer {
  const samples = 16_000;
  const wav = Buffer.alloc(44 + samples * 2);
  wav.write('RIFF', 0);
  wav.writeUInt32LE(36 + samples * 2, 4);
  wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(8_000, 24);
  wav.writeUInt32LE(16_000, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(samples * 2, 40);
  for (let i = 0; i < samples; i += 1) {
    wav.writeInt16LE(Math.round(2_000 * Math.sin((2 * Math.PI * 440 * i) / 8_000)), 44 + i * 2);
  }
  return wav;
}

function call(id: string, playable: boolean) {
  return {
    id,
    connectionId: '0c000000-0000-4000-8000-0000000000ff',
    envoCallId: '1798361225.7',
    firstSeen: 'webhook',
    direction: 'outbound',
    status: 'ended',
    answered: true,
    disposition: 'answered',
    from: '101',
    to: '+8801700000000',
    customerPhone: '+8801700000000',
    extension: '101',
    person: { id: 'usr_agent', name: 'Demo agent with a long name' },
    customer: { id: '0d000000-0000-4000-8000-000000000001', name: 'A demo customer name' },
    order: { id: '0e000000-0000-4000-8000-000000000001', orderNo: 'DEM-2612-00170' },
    orderOwner: null,
    talkSeconds: 61,
    durationSeconds: 70,
    occurredAt: '2026-12-28T06:42:34.000Z',
    requestedAt: null,
    startedAt: '2026-12-28T06:42:34.000Z',
    answeredAt: '2026-12-28T06:42:40.000Z',
    endedAt: '2026-12-28T06:43:41.000Z',
    recording: { playable },
    outcome: null,
    wrapUp: {
      result: 'reached',
      note: 'The buyer confirmed the size and the address, and asked for delivery on Thursday.',
      callBackAt: null,
      byUserId: 'usr_agent',
      byName: 'Demo agent with a long name',
      at: '2026-12-28T06:44:00.000Z',
    },
    suggestedResult: null,
    canWrapUp: false,
    error: null,
  };
}

const BUYER = '0d000000-0000-4000-8000-000000000001';
const SUGGESTIONS = [
  {
    customerId: BUYER,
    name: 'Demo Buyer One',
    phone: '+8801712345678',
    relation: 'own',
    orders: 4,
    lastOrderAt: '2026-12-20T06:00:00.000Z',
  },
  {
    customerId: '0d000000-0000-4000-8000-000000000002',
    name: 'Demo Buyer Two',
    phone: '+8801712345999',
    relation: 'relative',
    orders: 1,
    lastOrderAt: '2026-12-01T06:00:00.000Z',
  },
];

interface Asked {
  /** The `Range` of every request for the first call's recording. */
  readonly recording: string[];
  readonly suggest: string[];
  readonly placed: unknown[];
}

async function stubApi(page: Page, options: { extension?: boolean } = {}): Promise<Asked> {
  const asked: Asked = { recording: [], suggest: [], placed: [] };
  const audio = tone();
  await page.route(`${API}/**`, async (route) => {
    const request = route.request();
    const url = new URL(request.url()).pathname;
    const cors = {
      'access-control-allow-origin': request.headers().origin ?? 'http://localhost:5163',
      'access-control-allow-credentials': 'true',
      'access-control-allow-headers': 'content-type,x-csrf-token,range',
      'access-control-allow-methods': 'GET,POST,PUT,OPTIONS',
    };
    if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
    const json = (body: unknown, status = 200) =>
      route.fulfill({
        status,
        contentType: 'application/json',
        headers: { ...cors, 'set-cookie': 'erp_csrf=test-csrf-token; Path=/; SameSite=Lax' },
        body: JSON.stringify(body),
      });
    if (url === '/v1/me') {
      return json({
        userId: 'usr_admin',
        orgId: ORG,
        roles: ['org_admin'],
        branchIds: [],
        isSuperAdmin: false,
        requestId: 'req_test',
      });
    }
    if (url === '/v1/me/orgs') {
      return json({
        orgs: [{ orgId: ORG, slug: 'demo', displayName: 'Demo', roles: ['org_admin'] }],
      });
    }
    if (url === '/v1/me/active-org') return json({ orgId: ORG, roles: ['org_admin'] });
    if (url === '/v1/team/me') {
      return json({ profile: { workTypes: [], hubLocationId: null }, presence: null });
    }
    if (url === '/v1/telephony/me') {
      // A desk phone: the ERP rings it, and starts no phone in the browser.
      return json({
        phone:
          options.extension === true
            ? {
                connectionId: '0c000000-0000-4000-8000-0000000000ff',
                connectionName: 'Demo',
                extension: '101',
                baseUrl: 'https://envo.example',
                ready: false,
                notReady: 'no_web_phone',
              }
            : null,
      });
    }
    if (url === '/v1/telephony/suggest') {
      const { q } = request.postDataJSON() as { q: string };
      asked.suggest.push(q);
      const digits = q.replace(/\D/g, '');
      return json({
        items: SUGGESTIONS.filter((item) =>
          digits === ''
            ? item.name.toLowerCase().includes(q.toLowerCase())
            : item.phone.includes(digits),
        ),
      });
    }
    if (url === '/v1/telephony/calls') {
      asked.placed.push(request.postDataJSON());
      return json({ call: call(CALL, false), repeated: false }, 201);
    }
    if (url === '/v1/telephony/calls/search') {
      return json({
        items: [
          call(CALL, true),
          call('0c000000-0000-4000-8000-000000000002', true),
          call('0c000000-0000-4000-8000-000000000003', false),
        ],
        nextCursor: null,
      });
    }
    if (url === `/v1/telephony/calls/${CALL}/recording`) {
      asked.recording.push(request.headers().range ?? 'whole');
      return route.fulfill({
        status: 200,
        headers: { ...cors, 'content-type': 'audio/wav', 'accept-ranges': 'bytes' },
        body: audio,
      });
    }
    return json({ items: [] });
  });
  return asked;
}

const shot = async (page: Page, name: string) => {
  mkdirSync(SHOTS, { recursive: true });
  await page.screenshot({ path: `${SHOTS}/${name}.png` });
};

const dark = (page: Page) => page.evaluate(() => document.documentElement.classList.add('dark'));

test.use({ viewport: { width: 1440, height: 900 }, actionTimeout: 5_000 });

for (const width of [1440, 1024, 390]) {
  test(`a recording on the Calls page can be found and played, ${String(width)} px wide`, async ({
    page,
  }) => {
    await page.setViewportSize({ width, height: 900 });
    const asked = await stubApi(page);
    await page.goto('/calls');
    const rows = page.getByRole('table').getByRole('row');
    await expect(rows).toHaveCount(4);
    // One press, and only for a call that has a recording.
    await expect(rows.nth(3).getByText('No recording')).toBeVisible();
    expect(asked.recording).toEqual([]);
    const play = rows.nth(1).getByRole('button', { name: 'Play the recording' });
    await play.scrollIntoViewIfNeeded();
    if (width === 1440) await shot(page, 'a-calls-play');
    await play.click();

    const player = rows.nth(1).locator('audio');
    await expect(player).toBeVisible();
    // The whole point: a player with room for its own Play, clock and slider.
    expect((await player.boundingBox())?.width ?? 0).toBeGreaterThanOrEqual(240);
    await expect
      .poll(() => player.evaluate((node: HTMLAudioElement) => node.currentTime))
      .toBeGreaterThan(0.2);
    expect(asked.recording.length).toBeGreaterThan(0);
    if (width === 1440) await shot(page, 'a-calls-playing');
  });
}

test('the dial pad offers customers while a number is typed, and calls the one picked', async ({
  page,
}) => {
  const asked = await stubApi(page, { extension: true });
  await page.goto('/calls');
  const banner = page.getByRole('banner');
  await banner.getByRole('button', { name: 'Dial pad' }).click();
  const pad = page.getByRole('dialog', { name: 'Call a number' });
  const field = pad.getByRole('combobox', { name: 'Number or customer’s name' });
  await expect(field).toBeFocused();
  const callButton = pad.getByRole('button', { name: /^Call/ });
  await expect(callButton).toBeDisabled();

  // The keys and the keyboard write in the same field.
  for (const key of ['0', '1', '7', '1']) {
    await pad.getByRole('button', { name: key, exact: true }).click();
  }
  await page.keyboard.type('2');
  await expect(field).toHaveValue('01712');
  const options = pad.getByRole('option');
  await expect(options).toHaveCount(2);
  await expect(options.first()).toContainText('Demo Buyer One');
  await expect(options.nth(1)).toContainText('A relative’s');
  await shot(page, 'b-dial-pad-suggestions');
  await dark(page);
  await shot(page, 'b-dial-pad-suggestions-dark');

  // Picked by keyboard: the number is filled in, and nothing is dialled yet.
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await expect(field).toHaveValue('01712345678');
  expect(asked.placed).toEqual([]);
  await expect(callButton).toHaveText('Call Demo Buyer One');
  await page.keyboard.press('Enter');
  await expect(pad.getByText('Your phone is ringing.')).toBeVisible();
  expect(asked.placed).toEqual([{ customerId: BUYER, phone: '01712345678' }]);
  await shot(page, 'b-dial-pad-ringing-dark');
});

test('the dial pad calls a number nobody has, and finds a customer by name', async ({ page }) => {
  const asked = await stubApi(page, { extension: true });
  await page.goto('/calls');
  await page.getByRole('main').getByRole('button', { name: 'Dial pad' }).click();
  const pad = page.getByRole('dialog', { name: 'Call a number' });
  const field = pad.getByRole('combobox');
  await field.fill('buyer two');
  await expect(pad.getByRole('option')).toHaveCount(1);
  await pad.getByRole('option').click();
  await expect(field).toHaveValue('01712345999');

  // Pasted out of a chat, spaces and all.
  await field.fill('+880 1899-000 111');
  await expect(pad.getByText('No customer of yours matches.')).toBeVisible();
  await pad.getByRole('button', { name: 'Call 01899000111' }).click();
  await expect(pad.getByText('Your phone is ringing.')).toBeVisible();
  expect(asked.placed).toEqual([{ phone: '01899000111' }]);

  // Closed and opened again, the number is still there.
  await page.keyboard.press('Escape');
  await expect(pad).toBeHidden();
  await page.getByRole('main').getByRole('button', { name: 'Dial pad' }).click();
  await expect(field).toHaveValue('+880 1899-000 111');
});

test('a person with no extension is told so on the Calls page, and has no pad in the top bar', async ({
  page,
}) => {
  await stubApi(page);
  await page.goto('/calls');
  await page.getByRole('main').getByRole('button', { name: 'Dial pad' }).click();
  const pad = page.getByRole('dialog', { name: 'Call a number' });
  await pad.getByRole('combobox').fill('01712345678');
  await expect(pad.getByText('You have no phone extension yet')).toBeVisible();
  await expect(pad.getByRole('button', { name: /^Call/ })).toBeDisabled();
  await expect(page.getByRole('banner').getByRole('button', { name: 'Dial pad' })).toHaveCount(0);
});
