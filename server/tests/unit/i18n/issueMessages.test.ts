/**
 * User-facing texts added or changed for the QA issues, in all five languages,
 * plus issue 68 (pickup notification wording).
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { translateText } from '@src/app/i18n/i18n';
import {
  SPLIT_SEARCH_NO_TIME_MESSAGE,
  buildSplitSearchMessage,
  formatSplitSearchEnd,
  getSplitSearchEnd,
} from '@src/app/utils/splitSearchWindow.utils';

const LANGS = ['en', 'el', 'he', 'ru', 'uk'] as const;
const src = (p: string) =>
  readFileSync(fileURLToPath(new URL(`../../../src/app/${p}`, import.meta.url)), 'utf8');

const OFFLINE = 'You are offline. Go online to accept rides.';

const now = new Date('2026-12-10T08:00:00Z');
const inMin = (m: number) => new Date(now.getTime() + m * 60000);

// Issue 15, and re-test issue 12 ("says an hour, turned private within minutes"):
// the text said "until 1 hour before pickup" for every booking, also for one
// made minutes before pickup.
describe('split search wording says WHEN the Solo fallback really happens', () => {
  it('the handler builds the text from the real search window', () => {
    const handler = src('socket/handlers/ride/splitRideRequest.handler.ts');
    expect(handler).toContain('buildSplitSearchMessage(');
    expect(handler).not.toContain('until 1 hour before pickup');
    expect(handler).not.toContain('1h Solo fallback');
  });

  it('booked well ahead: the search ends 1 hour before pickup', () => {
    expect(getSplitSearchEnd(now, inMin(300), 1)).toEqual(inMin(240));
    expect(buildSplitSearchMessage(inMin(300), 1, now)).toContain(
      `until ${formatSplitSearchEnd(inMin(240), now)}.`,
    );
  });

  it('booked 90 minutes ahead: a full hour of search', () => {
    expect(getSplitSearchEnd(now, inMin(90), 1)).toEqual(inMin(60));
  });

  it('booked 40 minutes ahead: the search ends 15 minutes before pickup', () => {
    expect(getSplitSearchEnd(now, inMin(40), 1)).toEqual(inMin(25));
  });

  it('booked 10 minutes ahead: the rider is told the ride goes out as Solo', () => {
    expect(buildSplitSearchMessage(inMin(10), 1, now)).toBe(SPLIT_SEARCH_NO_TIME_MESSAGE);
  });

  it('the time is a 12-hour clock time, with the day when it is not today', () => {
    expect(formatSplitSearchEnd(inMin(60), now)).toMatch(/^\d{1,2}:\d{2} [AP]M$/);
    expect(formatSplitSearchEnd(inMin(49 * 60), now)).toMatch(/^\d{1,2}:\d{2} [AP]M, \d{2}\/\d{2}$/);
  });

  it.each(LANGS.filter((l) => l !== 'en'))('both texts are translated to %s', (lang) => {
    const until = buildSplitSearchMessage(inMin(49 * 60), 1, now);
    for (const text of [until, SPLIT_SEARCH_NO_TIME_MESSAGE]) {
      const translated = translateText(text, lang);
      expect(translated).not.toBe(text);
      expect(translated).toContain('Solo');
    }
    expect(translateText(until, lang)).toContain(formatSplitSearchEnd(inMin(48 * 60), now));
  });
});

describe('split ride: a co-rider cancelled before the trip started', () => {
  const text = 'Another passenger has cancelled. Your fare is now €60.00 (was €40.00).';

  it('the cancel handler sends the new fare with the old one', () => {
    const handler = src('socket/handlers/ride/rideCancelAfterAccept.handler.ts');
    expect(handler).toContain('Your fare is now €${newFare.toFixed(2)} (was €${oldFare!.toFixed(2)}).');
    expect(handler).toContain("'Fare Updated'");
  });

  it.each(LANGS.filter((l) => l !== 'en'))('the notification is translated to %s and keeps both amounts', (lang) => {
    const translated = translateText(text, lang);
    expect(translated).not.toBe(text);
    expect(translated).toContain('€60.00');
    expect(translated).toContain('€40.00');
    expect(translateText('Fare Updated', lang)).not.toBe('Fare Updated');
  });
});

describe('ISSUE 58: offline-accept message', () => {
  it.each(LANGS.filter((l) => l !== 'en'))('is translated to %s', (lang) => {
    expect(translateText(OFFLINE, lang)).not.toBe(OFFLINE);
  });
});

describe('ISSUE 68: "Driver has picked you up. Safe journey." is not sent by the server', () => {
  it('the registered pickup handler is pickUpRideClean.handler', () => {
    expect(src('socket/socket.event.ts')).toMatch(
      /import \{ pickUpRideHandler \} from '\.\/handlers\/ride\/pickUpRideClean\.handler'/,
    );
  });

  it('the registered pickup handler never contains the old wording', () => {
    const handler = src('socket/handlers/ride/pickUpRideClean.handler.ts');
    expect(handler).not.toMatch(/Safe journey/i);
    expect(handler).not.toMatch(/Driver has picked you up/);
  });

  it('even if the old English text reaches the translator, it is rewritten to the corrected sentence', () => {
    expect(translateText('Driver has picked you up. Safe journey!', 'en')).toBe(
      'Your driver has picked you up. Have a safe journey!',
    );
  });
});
