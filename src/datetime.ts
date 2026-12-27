/**
 * DateTime class
 *
 * Immutable date/time with timezone support.
 */

import { Duration } from './duration.js';
import type { WallClock } from './internal.js';
import {
  daysInMonth,
  escapeRegExp,
  formatOffset,
  getOffsetMinutes,
  getWallClock,
  humanizeDelta,
  normalizeZone,
  pad,
  wallClockToTimestamp,
  weekdayOf,
} from './internal.js';
import type { Locale } from './locale.js';
import { getDefaultLocale, setDefaultLocale, weekPhrase } from './locale.js';
import type {
  DateObject,
  DateTimeOptions,
  DurationObject,
  ParseOptions,
  RelativeTimeOptions,
  TimeObject,
  TimeUnit,
} from './types.js';

/**
 * Strict ISO 8601 pattern (extended format):
 * - 2024-06-09
 * - 2024-06-09T10:30
 * - 2024-06-09T10:30:00
 * - 2024-06-09T10:30:00.123
 * - with optional suffix: Z, +09:00, -05:30, +0900
 */
const ISO_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(Z|[+-]\d{2}:?\d{2})?)?$/;

/**
 * Parse tokens supported by DateTime.fromFormat, ordered longest-first
 * so the tokenizer is greedy.
 */
const PARSE_TOKENS: Record<string, { pattern: string; field: string }> = {
  YYYY: { pattern: '(\\d{4})', field: 'year' },
  MM: { pattern: '(\\d{2})', field: 'month' },
  M: { pattern: '(\\d{1,2})', field: 'month' },
  DD: { pattern: '(\\d{2})', field: 'day' },
  D: { pattern: '(\\d{1,2})', field: 'day' },
  HH: { pattern: '(\\d{2})', field: 'hour' },
  H: { pattern: '(\\d{1,2})', field: 'hour' },
  hh: { pattern: '(\\d{2})', field: 'hour12' },
  h: { pattern: '(\\d{1,2})', field: 'hour12' },
  mm: { pattern: '(\\d{2})', field: 'minute' },
  m: { pattern: '(\\d{1,2})', field: 'minute' },
  ss: { pattern: '(\\d{2})', field: 'second' },
  s: { pattern: '(\\d{1,2})', field: 'second' },
  SSS: { pattern: '(\\d{3})', field: 'millisecond' },
  A: { pattern: '(AM|PM)', field: 'meridiem' },
  a: { pattern: '(am|pm)', field: 'meridiem' },
};

const PARSE_TOKEN_REGEX =
  /\[([^\]]*)\]|YYYY|MMMM|MMM|MM|M|DD|D|dddd|ddd|HH|H|hh|h|mm|m|ss|s|SSS|A|a/g;

// ============================================================================
// DATETIME
// ============================================================================

/**
 * Immutable DateTime class with timezone support
 *
 * @example
 * ```typescript
 * const now = DateTime.now();
 * const tokyo = DateTime.now('Asia/Tokyo');
 * const custom = DateTime.fromISO('2024-06-09T10:30:00Z');
 * ```
 */
export class DateTime {
  // Private fields (immutable)
  readonly #timestamp: number;
  readonly #timezone: string;
  readonly #locale: Locale | undefined;

  /**
   * Private constructor - use factory methods
   */
  private constructor(timestamp: number, timezone: string, locale?: Locale) {
    this.#timestamp = timestamp;
    this.#timezone = timezone;
    this.#locale = locale;
  }

  /** Effective locale: per-instance override or the global default */
  get #effectiveLocale(): Locale {
    return this.#locale ?? getDefaultLocale();
  }

  /**
   * Set the global default locale for all DateTime and Duration output
   *
   * @example
   * ```typescript
   * import { DateTime, fr } from '@yedoma-labs/tuuru-chrono-tz';
   * DateTime.setDefaultLocale(fr);
   * DateTime.now().format('MMMM'); // "juin"
   * ```
   */
  static setDefaultLocale(locale: Locale): void {
    setDefaultLocale(locale);
  }

  /**
   * Per-instance locale (immutable; only affects this instance's output)
   *
   * @example
   * ```typescript
   * import { de } from '@yedoma-labs/tuuru-chrono-tz';
   * dt.setLocale(de).format('dddd'); // "Sonntag"
   * ```
   */
  setLocale(locale: Locale): DateTime {
    return new DateTime(this.#timestamp, this.#timezone, locale);
  }

  /** Name of the locale this instance renders with */
  get locale(): string {
    return this.#effectiveLocale.name;
  }

  // =========================================================================
  // FACTORY METHODS
  // =========================================================================

  /**
   * Create DateTime for current time
   *
   * @param timezone - IANA timezone (default: UTC)
   *
   * @example
   * ```typescript
   * DateTime.now(); // UTC
   * DateTime.now('America/New_York');
   * DateTime.now('local');
   * ```
   */
  static now(timezone: string = 'UTC'): DateTime {
    return new DateTime(Date.now(), normalizeZone(timezone));
  }

  /**
   * Create DateTime for current time in UTC
   */
  static nowUTC(): DateTime {
    return new DateTime(Date.now(), 'UTC');
  }

  /**
   * Earliest of the given DateTimes (by instant)
   *
   * @throws {Error} If called with no arguments
   *
   * @example
   * ```typescript
   * DateTime.min(a, b, c);
   * ```
   */
  static min(...dates: DateTime[]): DateTime {
    if (dates.length === 0) {
      throw new Error('DateTime.min requires at least one argument');
    }
    return dates.reduce((earliest, d) => (d.#timestamp < earliest.#timestamp ? d : earliest));
  }

  /**
   * Latest of the given DateTimes (by instant)
   *
   * @throws {Error} If called with no arguments
   */
  static max(...dates: DateTime[]): DateTime {
    if (dates.length === 0) {
      throw new Error('DateTime.max requires at least one argument');
    }
    return dates.reduce((latest, d) => (d.#timestamp > latest.#timestamp ? d : latest));
  }

  /**
   * Parse ISO 8601 string (strict)
   *
   * Accepts extended-format ISO 8601 only. Rejects impossible dates
   * (e.g. 2024-02-30) and out-of-range time components.
   *
   * Strings without a timezone suffix are interpreted in
   * `options.timezone` (default: UTC).
   *
   * @param iso - ISO 8601 string
   * @param options - Parse options
   * @throws {Error} If the string is not valid ISO 8601
   *
   * @example
   * ```typescript
   * DateTime.fromISO('2024-06-09T10:30:00Z');
   * DateTime.fromISO('2024-06-09T10:30:00+09:00');
   * DateTime.fromISO('2024-06-09', { timezone: 'America/New_York' });
   * ```
   */
  static fromISO(iso: string, options?: ParseOptions): DateTime {
    if (typeof iso !== 'string') {
      throw new Error(`Invalid ISO 8601 input: expected string, got ${typeof iso}`);
    }

    const match = ISO_PATTERN.exec(iso);
    if (!match) {
      throw new Error(`Invalid ISO 8601 format: "${iso}"`);
    }

    // biome-ignore lint/style/noNonNullAssertion: value is initialized before use
    const year = parseInt(match[1]!, 10);
    // biome-ignore lint/style/noNonNullAssertion: value is initialized before use
    const month = parseInt(match[2]!, 10);
    // biome-ignore lint/style/noNonNullAssertion: value is initialized before use
    const day = parseInt(match[3]!, 10);
    const hour = match[4] !== undefined ? parseInt(match[4], 10) : 0;
    const minute = match[5] !== undefined ? parseInt(match[5], 10) : 0;
    const second = match[6] !== undefined ? parseInt(match[6], 10) : 0;
    const millisecond = match[7] !== undefined ? parseInt(match[7].padEnd(3, '0'), 10) : 0;
    const suffix = match[8];

    if (month < 1 || month > 12) {
      throw new Error(`Invalid ISO 8601 date: month out of range in "${iso}"`);
    }
    if (day < 1 || day > daysInMonth(year, month)) {
      throw new Error(`Invalid ISO 8601 date: day out of range in "${iso}"`);
    }
    if (hour > 23 || minute > 59 || second > 59) {
      throw new Error(`Invalid ISO 8601 time: component out of range in "${iso}"`);
    }

    const wc: WallClock = { year, month, day, hour, minute, second, millisecond };

    if (suffix === 'Z') {
      const ts = Date.UTC(year, month - 1, day, hour, minute, second, millisecond);
      return new DateTime(ts, 'UTC');
    }

    if (suffix) {
      // Fixed offset suffix like +09:00 / -0530
      const sign = suffix[0] === '-' ? -1 : 1;
      const digits = suffix.replace(':', '').slice(1);
      const offsetMinutes =
        sign * (parseInt(digits.slice(0, 2), 10) * 60 + parseInt(digits.slice(2), 10));

      if (Math.abs(offsetMinutes) > 14 * 60) {
        throw new Error(`Invalid ISO 8601 offset: out of range in "${iso}"`);
      }

      const ts =
        Date.UTC(year, month - 1, day, hour, minute, second, millisecond) - offsetMinutes * 60000;
      const tz = options?.timezone ? normalizeZone(options.timezone) : 'UTC';
      return new DateTime(ts, tz);
    }

    // No suffix: interpret as wall-clock time in the given timezone
    const tz = normalizeZone(options?.timezone ?? 'UTC');
    return new DateTime(wallClockToTimestamp(wc, tz), tz);
  }

  /**
   * Parse custom format (strict)
   *
   * The input must match the pattern exactly — no extra characters,
   * no impossible dates. Year, month and day tokens are required;
   * missing time components default to 0.
   *
   * Tokens: `YYYY`, `MM`/`M`, `DD`/`D`, `HH`/`H` (0-23), `hh`/`h` (1-12,
   * requires `A`/`a`), `mm`/`m`, `ss`/`s`, `SSS`, `A`/`a` (AM/PM),
   * `[text]` escaped literal. The string is interpreted as wall-clock
   * time in `options.timezone` (default: UTC).
   *
   * @param str - Date string
   * @param format - Format pattern
   * @param options - Parse options
   * @throws {Error} If the string does not match or the date is invalid
   *
   * @example
   * ```typescript
   * DateTime.fromFormat('2024-06-09 10:30', 'YYYY-MM-DD HH:mm');
   * DateTime.fromFormat('09/06/2024 7:05 PM', 'DD/MM/YYYY h:mm A');
   * ```
   */
  static fromFormat(str: string, format: string, options?: ParseOptions): DateTime {
    if (typeof str !== 'string' || typeof format !== 'string') {
      throw new Error('fromFormat expects string input and format');
    }

    const locale = options?.locale ?? getDefaultLocale();

    // Build a case-insensitive name → number lookup, longest names first so
    // the alternation prefers "March" over "Mar". Returns the alternation
    // source and a decoder.
    const nameToken = (
      full: readonly string[],
      short: readonly string[],
    ): { pattern: string; map: Map<string, number> } => {
      const map = new Map<string, number>();
      // biome-ignore lint/suspicious/useIterableCallbackReturn: callback result is intentionally ignored
      full.forEach((n, i) => map.set(n.toLowerCase(), i + 1));
      // biome-ignore lint/suspicious/useIterableCallbackReturn: callback result is intentionally ignored
      short.forEach((n, i) => map.set(n.toLowerCase(), i + 1));
      // Longest names first so "March" beats "Mar" in the alternation
      const sorted = [...new Set([...full, ...short])].sort((a, b) => b.length - a.length);
      return { pattern: `(${sorted.map(escapeRegExp).join('|')})`, map };
    };

    // Compile the format pattern into a regex, recording per-capture decoders
    const fields: Array<{ field: string; decode: (s: string) => number | string }> = [];
    const seen = new Set<string>();
    let regexSource = '^';
    let lastIndex = 0;

    const addField = (field: string, decode: (s: string) => number | string) => {
      if (seen.has(field)) {
        throw new Error(`Duplicate token for "${field}" in format "${format}"`);
      }
      seen.add(field);
      fields.push({ field, decode });
    };

    PARSE_TOKEN_REGEX.lastIndex = 0;
    let tokenMatch: RegExpExecArray | null;
    // biome-ignore lint/suspicious/noAssignInExpressions: compact assignment in expression is intentional
    while ((tokenMatch = PARSE_TOKEN_REGEX.exec(format)) !== null) {
      // Literal text between tokens must match exactly
      regexSource += escapeRegExp(format.slice(lastIndex, tokenMatch.index));
      const tok = tokenMatch[0];

      if (tokenMatch[1] !== undefined) {
        regexSource += escapeRegExp(tokenMatch[1]); // [escaped] literal
      } else if (tok === 'MMMM' || tok === 'MMM') {
        // Match either full or abbreviated month names (lenient)
        const nt = nameToken(locale.months, locale.monthsShort);
        regexSource += nt.pattern;
        // biome-ignore lint/style/noNonNullAssertion: value is initialized before use
        addField('month', (s) => nt.map.get(s.toLowerCase())!);
      } else if (tok === 'dddd' || tok === 'ddd') {
        // Weekday names are parsed and validated but do not set the date
        const nt = nameToken(locale.weekdays, locale.weekdaysShort);
        regexSource += nt.pattern;
        // biome-ignore lint/style/noNonNullAssertion: value is initialized before use
        addField('weekday', (s) => nt.map.get(s.toLowerCase())!);
      } else if (tok === 'A' || tok === 'a') {
        // biome-ignore lint/style/noNonNullAssertion: value is initialized before use
        const token = PARSE_TOKENS[tok]!;
        regexSource += token.pattern;
        addField(token.field, (s) => s.toUpperCase());
      } else {
        // biome-ignore lint/style/noNonNullAssertion: value is initialized before use
        const token = PARSE_TOKENS[tok]!;
        regexSource += token.pattern;
        addField(token.field, (s) => parseInt(s, 10));
      }
      lastIndex = tokenMatch.index + tokenMatch[0].length;
    }
    regexSource += `${escapeRegExp(format.slice(lastIndex))}$`;

    const match = new RegExp(regexSource, 'i').exec(str);
    if (!match) {
      throw new Error(`Input "${str}" does not match format "${format}"`);
    }

    const values: Record<string, number | string> = Object.create(null);
    fields.forEach(({ field, decode }, i) => {
      // biome-ignore lint/style/noNonNullAssertion: value is initialized before use
      values[field] = decode(match[i + 1]!);
    });

    const num = (field: string): number | undefined =>
      values[field] === undefined ? undefined : (values[field] as number);

    if (num('hour') !== undefined && num('hour12') !== undefined) {
      throw new Error(`Format "${format}" mixes 24-hour and 12-hour tokens`);
    }
    // biome-ignore lint/complexity/useLiteralKeys: bracket access is required for index signatures (noPropertyAccessFromIndexSignature)
    if (num('hour12') !== undefined && values['meridiem'] === undefined) {
      throw new Error(`Format "${format}" uses 12-hour token without AM/PM token`);
    }
    for (const required of ['year', 'month', 'day']) {
      if (values[required] === undefined) {
        throw new Error(`Format "${format}" is missing a ${required} token`);
      }
    }

    let hour = 0;
    if (num('hour') !== undefined) {
      // biome-ignore lint/style/noNonNullAssertion: value is initialized before use
      hour = num('hour')!;
    } else if (num('hour12') !== undefined) {
      // biome-ignore lint/style/noNonNullAssertion: value is initialized before use
      const h12 = num('hour12')!;
      if (h12 < 1 || h12 > 12) {
        throw new Error(`Invalid 12-hour value ${h12} in "${str}"`);
      }
      // biome-ignore lint/complexity/useLiteralKeys: bracket access is required for index signatures (noPropertyAccessFromIndexSignature)
      const isPM = values['meridiem'] === 'PM';
      hour = (h12 % 12) + (isPM ? 12 : 0);
    }

    return DateTime.fromObject(
      {
        // biome-ignore lint/style/noNonNullAssertion: value is initialized before use
        year: num('year')!,
        // biome-ignore lint/style/noNonNullAssertion: value is initialized before use
        month: num('month')!,
        // biome-ignore lint/style/noNonNullAssertion: value is initialized before use
        day: num('day')!,
        hour,
        minute: num('minute') ?? 0,
        second: num('second') ?? 0,
        millisecond: num('millisecond') ?? 0,
      },
      options?.timezone !== undefined ? { timezone: options.timezone } : undefined,
    );
  }

  /**
   * Create from Unix timestamp (seconds)
   */
  static fromUnix(seconds: number, timezone: string = 'UTC'): DateTime {
    return new DateTime(seconds * 1000, normalizeZone(timezone));
  }

  /**
   * Create from milliseconds timestamp
   */
  static fromMilliseconds(ms: number, timezone: string = 'UTC'): DateTime {
    return new DateTime(ms, normalizeZone(timezone));
  }

  /**
   * Create from JavaScript Date
   */
  static fromDate(date: Date, timezone: string = 'UTC'): DateTime {
    return new DateTime(date.getTime(), normalizeZone(timezone));
  }

  /**
   * Create from object (wall-clock time in `options.timezone`, default UTC)
   *
   * @example
   * ```typescript
   * DateTime.fromObject({ year: 2024, month: 6, day: 9, hour: 10 });
   * DateTime.fromObject({ year: 2024, month: 6, day: 9 }, { timezone: 'Asia/Tokyo' });
   * ```
   */
  static fromObject(obj: DateObject & TimeObject, options?: DateTimeOptions): DateTime {
    const wc: WallClock = {
      year: obj.year,
      month: obj.month,
      day: obj.day,
      hour: obj.hour ?? 0,
      minute: obj.minute ?? 0,
      second: obj.second ?? 0,
      millisecond: obj.millisecond ?? 0,
    };

    if (!Number.isInteger(wc.year)) {
      throw new Error('Invalid date object: year must be an integer');
    }
    if (wc.month < 1 || wc.month > 12) {
      throw new Error(`Invalid date object: month must be 1-12, got ${wc.month}`);
    }
    if (wc.day < 1 || wc.day > daysInMonth(wc.year, wc.month)) {
      throw new Error(`Invalid date object: day out of range for ${wc.year}-${wc.month}`);
    }
    if (
      wc.hour < 0 ||
      wc.hour > 23 ||
      wc.minute < 0 ||
      wc.minute > 59 ||
      wc.second < 0 ||
      wc.second > 59 ||
      wc.millisecond < 0 ||
      wc.millisecond > 999
    ) {
      throw new Error('Invalid date object: time component out of range');
    }

    const tz = normalizeZone(options?.timezone ?? 'UTC');
    return new DateTime(wallClockToTimestamp(wc, tz), tz);
  }

  // =========================================================================
  // GETTERS (timezone-aware)
  // =========================================================================

  get #wallClock(): WallClock {
    return getWallClock(this.#timestamp, this.#timezone);
  }

  get year(): number {
    return this.#wallClock.year;
  }

  /** Month 1-12 (NOT 0-11 like Date!) */
  get month(): number {
    return this.#wallClock.month;
  }

  get day(): number {
    return this.#wallClock.day;
  }

  get hour(): number {
    return this.#wallClock.hour;
  }

  get minute(): number {
    return this.#wallClock.minute;
  }

  get second(): number {
    return this.#wallClock.second;
  }

  get millisecond(): number {
    return this.#wallClock.millisecond;
  }

  /** Weekday 1-7 (1 = Monday, 7 = Sunday) */
  get weekday(): number {
    return weekdayOf(this.#wallClock);
  }

  /** Calendar quarter (1-4) */
  get quarter(): number {
    return Math.floor((this.#wallClock.month - 1) / 3) + 1;
  }

  /** Day of the year (1-366) */
  get dayOfYear(): number {
    const wc = this.#wallClock;
    const start = Date.UTC(wc.year, 0, 1);
    const current = Date.UTC(wc.year, wc.month - 1, wc.day);
    return Math.round((current - start) / 86400000) + 1;
  }

  /** Number of days in this instance's month (28-31) */
  get daysInMonth(): number {
    return daysInMonth(this.#wallClock.year, this.#wallClock.month);
  }

  /** Whether this instance's year is a leap year */
  get isLeapYear(): boolean {
    const y = this.#wallClock.year;
    return (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
  }

  /**
   * ISO 8601 week number (1-53)
   *
   * Weeks start Monday; week 1 is the week containing the year's first
   * Thursday. Matches `format` semantics and ISO 8601 §8.1.4.
   */
  get weekOfYear(): number {
    const wc = this.#wallClock;
    // Shift to the Thursday of this week, then count weeks from Jan 1
    const date = new Date(Date.UTC(wc.year, wc.month - 1, wc.day));
    const dayNum = (date.getUTCDay() + 6) % 7; // Mon=0..Sun=6
    date.setUTCDate(date.getUTCDate() - dayNum + 3); // Thursday of this week
    const firstThursday = new Date(Date.UTC(date.getUTCFullYear(), 0, 4));
    const firstDayNum = (firstThursday.getUTCDay() + 6) % 7;
    firstThursday.setUTCDate(firstThursday.getUTCDate() - firstDayNum + 3);
    return Math.round((date.getTime() - firstThursday.getTime()) / (7 * 86400000)) + 1;
  }

  get timezone(): string {
    return this.#timezone;
  }

  /** UTC offset in minutes, east-positive (Tokyo = +540, New York = -300/-240) */
  get offset(): number {
    return getOffsetMinutes(this.#timestamp, this.#timezone);
  }

  // =========================================================================
  // TIMEZONE OPERATIONS
  // =========================================================================

  /**
   * Convert to different timezone
   *
   * Default: same instant, different wall-clock representation.
   * With `keepLocalTime: true`: same wall-clock time, different instant
   * (like moment's `tz(zone, true)`).
   *
   * @param tz - IANA timezone
   * @param options - `keepLocalTime` to preserve the wall clock
   * @returns New DateTime in target timezone
   *
   * @example
   * ```typescript
   * const nyc = DateTime.fromISO('2024-06-09T09:00:00', { timezone: 'America/New_York' });
   * nyc.setTimezone('Asia/Tokyo');                        // 22:00 in Tokyo (same instant)
   * nyc.setTimezone('Asia/Tokyo', { keepLocalTime: true }); // 09:00 in Tokyo (new instant)
   * ```
   */
  setTimezone(tz: string, options?: { keepLocalTime?: boolean }): DateTime {
    const normalized = normalizeZone(tz);
    if (normalized === this.#timezone) return this;

    if (options?.keepLocalTime) {
      const ts = wallClockToTimestamp(this.#wallClock, normalized);
      return new DateTime(ts, normalized, this.#locale);
    }

    return new DateTime(this.#timestamp, normalized, this.#locale);
  }

  /**
   * Convert to UTC
   */
  toUTC(): DateTime {
    return this.setTimezone('UTC');
  }

  /**
   * Convert to local timezone
   */
  toLocal(): DateTime {
    return this.setTimezone(normalizeZone('local'));
  }

  // =========================================================================
  // SETTERS (return new instance)
  // =========================================================================

  setYear(year: number): DateTime {
    return this.set({ year });
  }

  setMonth(month: number): DateTime {
    return this.set({ month });
  }

  setDay(day: number): DateTime {
    return this.set({ day });
  }

  setTime(hour: number, minute: number, second?: number): DateTime {
    return this.set({ hour, minute, second: second ?? 0, millisecond: 0 });
  }

  /**
   * Set any combination of date/time components (timezone-aware)
   *
   * @example
   * ```typescript
   * dt.set({ year: 2025, month: 1 });
   * dt.set({ hour: 0, minute: 0 });
   * ```
   */
  set(values: Partial<DateObject & TimeObject>): DateTime {
    const wc = this.#wallClock;
    const merged: WallClock = {
      year: values.year ?? wc.year,
      month: values.month ?? wc.month,
      day: values.day ?? wc.day,
      hour: values.hour ?? wc.hour,
      minute: values.minute ?? wc.minute,
      second: values.second ?? wc.second,
      millisecond: values.millisecond ?? wc.millisecond,
    };

    if (merged.month < 1 || merged.month > 12) {
      throw new Error(`Invalid month: ${merged.month}`);
    }
    if (merged.day < 1 || merged.day > daysInMonth(merged.year, merged.month)) {
      throw new Error(`Invalid day ${merged.day} for ${merged.year}-${merged.month}`);
    }
    if (
      merged.hour < 0 ||
      merged.hour > 23 ||
      merged.minute < 0 ||
      merged.minute > 59 ||
      merged.second < 0 ||
      merged.second > 59 ||
      merged.millisecond < 0 ||
      merged.millisecond > 999
    ) {
      throw new Error('Invalid time component');
    }

    return new DateTime(wallClockToTimestamp(merged, this.#timezone), this.#timezone, this.#locale);
  }

  // =========================================================================
  // ARITHMETIC
  // =========================================================================

  /**
   * Add a duration (calendar-aware, immutable)
   *
   * Years/months/weeks/days are applied to the wall-clock time (so adding
   * 1 day across a DST transition keeps the same local time). Hours and
   * smaller are applied to the absolute timestamp. Month-end overflow is
   * clamped: Jan 31 + 1 month = Feb 28/29.
   *
   * @example
   * ```typescript
   * dt.add({ days: 1 });
   * dt.add({ months: 1, hours: 6 });
   * ```
   */
  add(duration: DurationObject): DateTime {
    // Reject non-finite components up front: otherwise they propagate into
    // the timestamp and only surface later as a cryptic native
    // "Invalid time value" from toISO/toDate.
    for (const [unit, value] of Object.entries(duration)) {
      if (value !== undefined && !Number.isFinite(value)) {
        throw new Error(`Invalid duration: ${unit} must be a finite number, got ${value}`);
      }
    }

    const wc = this.#wallClock;

    const monthsToAdd = (duration.years ?? 0) * 12 + (duration.months ?? 0);
    const daysToAdd = (duration.weeks ?? 0) * 7 + (duration.days ?? 0);

    let result: DateTime = this;

    if (monthsToAdd !== 0 || daysToAdd !== 0) {
      let year = wc.year;
      let month = wc.month;
      let day = wc.day;

      if (monthsToAdd !== 0) {
        const totalMonths = year * 12 + (month - 1) + monthsToAdd;
        year = Math.floor(totalMonths / 12);
        month = (((totalMonths % 12) + 12) % 12) + 1;
        day = Math.min(day, daysInMonth(year, month));
      }

      if (daysToAdd !== 0) {
        // Let Date.UTC handle day overflow across month/year boundaries
        const rolled = new Date(Date.UTC(year, month - 1, day + daysToAdd));
        year = rolled.getUTCFullYear();
        month = rolled.getUTCMonth() + 1;
        day = rolled.getUTCDate();
      }

      const ts = wallClockToTimestamp({ ...wc, year, month, day }, this.#timezone);
      result = new DateTime(ts, this.#timezone, this.#locale);
    }

    const timeMs =
      (duration.hours ?? 0) * 3600000 +
      (duration.minutes ?? 0) * 60000 +
      (duration.seconds ?? 0) * 1000 +
      (duration.milliseconds ?? 0);

    if (timeMs !== 0) {
      result = new DateTime(result.#timestamp + timeMs, this.#timezone, this.#locale);
    }

    return result;
  }

  /**
   * Subtract a duration (calendar-aware, immutable)
   */
  subtract(duration: DurationObject): DateTime {
    const negated: DurationObject = {};
    for (const [key, value] of Object.entries(duration)) {
      negated[key as keyof DurationObject] = -value;
    }
    return this.add(negated);
  }

  /**
   * Difference between two DateTimes
   *
   * @returns Duration (positive if `this` is after `other`)
   */
  diff(other: DateTime): Duration {
    return Duration.fromMilliseconds(this.#timestamp - other.#timestamp);
  }

  // =========================================================================
  // COMPARISON
  // =========================================================================

  isBefore(other: DateTime): boolean {
    return this.#timestamp < other.#timestamp;
  }

  isAfter(other: DateTime): boolean {
    return this.#timestamp > other.#timestamp;
  }

  isSameOrBefore(other: DateTime): boolean {
    return this.#timestamp <= other.#timestamp;
  }

  isSameOrAfter(other: DateTime): boolean {
    return this.#timestamp >= other.#timestamp;
  }

  /**
   * Check if two DateTimes are the same instant, or fall within the same
   * unit (evaluated in this DateTime's timezone)
   *
   * @example
   * ```typescript
   * a.isSame(b);          // exact same instant
   * a.isSame(b, 'day');   // same calendar day in a's timezone
   * ```
   */
  isSame(other: DateTime, unit?: TimeUnit): boolean {
    if (!unit) {
      return this.#timestamp === other.#timestamp;
    }
    return (
      this.startOf(unit).valueOf() === other.setTimezone(this.#timezone).startOf(unit).valueOf()
    );
  }

  /** -1 if this < other, 0 if equal, 1 if this > other. Safe for Array.sort. */
  compareTo(other: DateTime): -1 | 0 | 1 {
    return this.#timestamp < other.#timestamp ? -1 : this.#timestamp > other.#timestamp ? 1 : 0;
  }

  isBetween(start: DateTime, end: DateTime): boolean {
    return this.#timestamp >= start.#timestamp && this.#timestamp <= end.#timestamp;
  }

  // =========================================================================
  // FORMATTING
  // =========================================================================

  /**
   * Format with custom pattern (timezone-aware)
   *
   * Tokens:
   * - `YYYY` / `YY` - year (4 / 2 digit)
   * - `MMMM` / `MMM` / `MM` / `M` - month (name / abbr / padded / plain)
   * - `DD` / `D` - day of month
   * - `dddd` / `ddd` - weekday (name / abbr)
   * - `HH` / `H` - hour 0-23
   * - `hh` / `h` - hour 1-12
   * - `mm` / `m` - minute
   * - `ss` / `s` - second
   * - `SSS` - millisecond
   * - `A` / `a` - AM/PM / am/pm
   * - `Z` / `ZZ` - UTC offset (+09:00 / +0900)
   * - `[text]` - escaped literal
   *
   * @example
   * ```typescript
   * dt.format('YYYY-MM-DD HH:mm:ss');   // "2024-06-09 10:30:00"
   * dt.format('ddd, MMM D [at] h:mm A'); // "Sun, Jun 9 at 10:30 AM"
   * ```
   */
  format(pattern: string, options?: { locale?: Locale }): string {
    const wc = this.#wallClock;
    const offset = this.offset;
    const hour12 = wc.hour % 12 === 0 ? 12 : wc.hour % 12;
    const weekday = weekdayOf(wc); // reuse wc instead of re-reading via getter
    const locale = options?.locale ?? this.#effectiveLocale;

    const tokens: Record<string, string> = {
      YYYY: pad(wc.year, 4),
      YY: pad(wc.year % 100, 2),
      // biome-ignore lint/style/noNonNullAssertion: value is initialized before use
      MMMM: locale.months[wc.month - 1]!,
      // biome-ignore lint/style/noNonNullAssertion: value is initialized before use
      MMM: locale.monthsShort[wc.month - 1]!,
      MM: pad(wc.month, 2),
      M: String(wc.month),
      DD: pad(wc.day, 2),
      D: String(wc.day),
      // biome-ignore lint/style/noNonNullAssertion: value is initialized before use
      dddd: locale.weekdays[weekday - 1]!,
      // biome-ignore lint/style/noNonNullAssertion: value is initialized before use
      ddd: locale.weekdaysShort[weekday - 1]!,
      HH: pad(wc.hour, 2),
      H: String(wc.hour),
      hh: pad(hour12, 2),
      h: String(hour12),
      mm: pad(wc.minute, 2),
      m: String(wc.minute),
      ss: pad(wc.second, 2),
      s: String(wc.second),
      SSS: pad(wc.millisecond, 3),
      A: locale.meridiem(wc.hour, false),
      a: locale.meridiem(wc.hour, true),
      ZZ: formatOffset(offset, ''),
      Z: formatOffset(offset, ':'),
      Q: String(Math.floor((wc.month - 1) / 3) + 1),
      DDDD: pad(this.dayOfYear, 3),
      DDD: String(this.dayOfYear),
      WW: pad(this.weekOfYear, 2),
      W: String(this.weekOfYear),
    };

    return pattern.replace(
      /\[([^\]]*)\]|YYYY|YY|MMMM|MMM|MM|M|DDDD|DDD|DD|D|dddd|ddd|HH|H|hh|h|mm|m|ss|s|SSS|A|a|ZZ|Z|Q|WW|W/g,
      (match, literal) => (literal !== undefined ? literal : (tokens[match] ?? match)),
    );
  }

  /**
   * Format as ISO 8601 with timezone offset
   *
   * @example
   * ```typescript
   * DateTime.now('Asia/Tokyo').toISO();
   * // "2024-06-09T19:30:00.000+09:00"
   *
   * DateTime.nowUTC().toISO();
   * // "2024-06-09T10:30:00.000Z"
   * ```
   */
  toISO(): string {
    const wc = this.#wallClock;
    const offset = this.offset;

    const base =
      `${pad(wc.year, 4)}-${pad(wc.month, 2)}-${pad(wc.day, 2)}` +
      `T${pad(wc.hour, 2)}:${pad(wc.minute, 2)}:${pad(wc.second, 2)}.${pad(wc.millisecond, 3)}`;

    return base + (this.#timezone === 'UTC' ? 'Z' : formatOffset(offset, ':'));
  }

  toUnix(): number {
    return Math.floor(this.#timestamp / 1000);
  }

  toDate(): Date {
    return new Date(this.#timestamp);
  }

  /**
   * Format using `Intl.DateTimeFormat`, honoring the instance's locale and
   * timezone. The output is structurally correct for the locale — including
   * punctuation and field ordering — unlike `format()`, which only localises
   * month/weekday names.
   *
   * @example
   * ```typescript
   * dt.setLocale(de).toLocaleString({ dateStyle: 'long' })  // "15. Juni 2026"
   * dt.setLocale(ja).toLocaleString({ dateStyle: 'full' })  // "2026年6月15日月曜日"
   * dt.setLocale(ar).toLocaleString({ timeStyle: 'short' }) // "١٠:٣٠ ص"
   * ```
   */
  toLocaleString(options?: Intl.DateTimeFormatOptions): string {
    const tag = this.#effectiveLocale.name.replace(/_/g, '-');
    return new Intl.DateTimeFormat(tag, { timeZone: this.#timezone, ...options }).format(
      this.toDate(),
    );
  }

  /** `Intl`-formatted date only (`dateStyle: 'long'` by default). */
  toLocaleDateString(options?: Intl.DateTimeFormatOptions): string {
    return this.toLocaleString({ dateStyle: 'long', ...options });
  }

  /** `Intl`-formatted time only (`timeStyle: 'medium'` by default). */
  toLocaleTimeString(options?: Intl.DateTimeFormatOptions): string {
    return this.toLocaleString({ timeStyle: 'medium', ...options });
  }

  /**
   * Format using the locale's `dateFormats` patterns (if defined) or fall
   * back to `Intl.DateTimeFormat` with the matching `dateStyle`.
   *
   * @example
   * ```typescript
   * // If the de locale defines dateFormats.long = 'D. MMMM YYYY':
   * dt.setLocale(de).formatLocalized('long') // "15. Juni 2026"
   * // Otherwise falls back to Intl:
   * dt.setLocale(de).formatLocalized('long') // "15. Juni 2026" (from Intl)
   * ```
   */
  formatLocalized(style: 'short' | 'medium' | 'long' | 'full'): string {
    const locale = this.#effectiveLocale;
    if (locale.dateFormats?.[style]) {
      return this.format(locale.dateFormats[style]);
    }
    return this.toLocaleString({ dateStyle: style });
  }

  // =========================================================================
  // RELATIVE TIME
  // =========================================================================

  /**
   * Relative time from now
   *
   * @example
   * ```typescript
   * pastDt.fromNow();   // "5 minutes ago"
   * futureDt.fromNow(); // "in 2 hours"
   * pastDt.fromNow({ short: true }); // "5m ago"
   * ```
   */
  fromNow(options?: RelativeTimeOptions): string {
    return humanizeDelta(
      this.#timestamp - Date.now(),
      options,
      options?.locale ?? this.#effectiveLocale,
    );
  }

  /**
   * Relative time to now (inverse of fromNow)
   *
   * @example
   * ```typescript
   * pastDt.toNow(); // "in 5 minutes"
   * ```
   */
  toNow(options?: RelativeTimeOptions): string {
    return humanizeDelta(
      Date.now() - this.#timestamp,
      options,
      options?.locale ?? this.#effectiveLocale,
    );
  }

  /**
   * Relative time from this DateTime to another
   *
   * @example
   * ```typescript
   * a.to(b); // "in 3 days" (if b is 3 days after a)
   * ```
   */
  to(other: DateTime, options?: RelativeTimeOptions): string {
    return humanizeDelta(
      other.valueOf() - this.#timestamp,
      options,
      options?.locale ?? this.#effectiveLocale,
    );
  }

  /**
   * Calendar-relative description (evaluated in this DateTime's timezone)
   *
   * @example
   * ```typescript
   * dt.toRelative(); // "today", "yesterday", "last Tuesday", "2024-03-15"
   * ```
   */
  toRelative(options?: { locale?: Locale }): string {
    const locale = options?.locale ?? this.#effectiveLocale;
    const today = new DateTime(Date.now(), this.#timezone).startOf('day');
    const thisDay = this.startOf('day');
    const dayDiff = Math.round((thisDay.valueOf() - today.valueOf()) / 86400000);

    if (dayDiff === 0) return locale.calendar.today;
    if (dayDiff === 1) return locale.calendar.tomorrow;
    if (dayDiff === -1) return locale.calendar.yesterday;

    // biome-ignore lint/style/noNonNullAssertion: value is initialized before use
    const weekdayName = locale.weekdays[this.weekday - 1]!;
    if (dayDiff > 1 && dayDiff < 7)
      return weekPhrase(locale.calendar.nextWeek, weekdayName, this.weekday);
    if (dayDiff < -1 && dayDiff > -7)
      return weekPhrase(locale.calendar.lastWeek, weekdayName, this.weekday);

    return this.format('YYYY-MM-DD');
  }

  // =========================================================================
  // UTILITIES
  // =========================================================================

  /**
   * Round down to the start of a unit (timezone-aware)
   *
   * Weeks start on Monday.
   *
   * @example
   * ```typescript
   * dt.startOf('day');   // 00:00:00.000
   * dt.startOf('month'); // 1st of month, 00:00:00.000
   * dt.startOf('week');  // Monday, 00:00:00.000
   * ```
   */
  startOf(unit: TimeUnit): DateTime {
    const wc = this.#wallClock;
    let target: WallClock;

    switch (unit) {
      case 'year':
        target = { year: wc.year, month: 1, day: 1, hour: 0, minute: 0, second: 0, millisecond: 0 };
        break;
      case 'month':
        target = { ...wc, day: 1, hour: 0, minute: 0, second: 0, millisecond: 0 };
        break;
      case 'week':
        // Resolve midnight on Monday, even if the input day skipped midnight.
        return this.subtract({ days: this.weekday - 1 }).startOf('day');
      case 'day':
        target = { ...wc, hour: 0, minute: 0, second: 0, millisecond: 0 };
        break;
      case 'hour':
        target = { ...wc, minute: 0, second: 0, millisecond: 0 };
        break;
      case 'minute':
        target = { ...wc, second: 0, millisecond: 0 };
        break;
      case 'second':
        target = { ...wc, millisecond: 0 };
        break;
      case 'millisecond':
        return this;
      default:
        throw new Error(`Invalid time unit: ${unit}`);
    }

    // Keep sub-day boundaries in the same occurrence of a repeated hour.
    const preferredOffset =
      unit === 'hour' || unit === 'minute' || unit === 'second' ? this.offset : undefined;
    const timestamp = wallClockToTimestamp(target, this.#timezone, preferredOffset);
    return new DateTime(timestamp, this.#timezone, this.#locale);
  }

  /**
   * Round up to the end of a unit (last millisecond, timezone-aware)
   *
   * @example
   * ```typescript
   * dt.endOf('day'); // 23:59:59.999
   * ```
   */
  endOf(unit: TimeUnit): DateTime {
    if (unit === 'millisecond') return this;

    if (unit === 'day' || unit === 'week' || unit === 'month' || unit === 'year') {
      // Calendar units end at local midnight of the next period. Resolve that
      // wall clock in the zone instead of adding 24 hours to the start: where
      // DST skips midnight (America/Havana, America/Santiago) the start is
      // 01:00, and adding a day to it would end the period an hour late.
      const start = this.startOf(unit).#wallClock;
      const next = new Date(Date.UTC(start.year, start.month - 1, start.day));
      if (unit === 'day') next.setUTCDate(next.getUTCDate() + 1);
      else if (unit === 'week') next.setUTCDate(next.getUTCDate() + 7);
      else if (unit === 'month') next.setUTCMonth(next.getUTCMonth() + 1);
      else next.setUTCFullYear(next.getUTCFullYear() + 1);

      const nextMidnight: WallClock = {
        year: next.getUTCFullYear(),
        month: next.getUTCMonth() + 1,
        day: next.getUTCDate(),
        hour: 0,
        minute: 0,
        second: 0,
        millisecond: 0,
      };
      const startOfNext = wallClockToTimestamp(nextMidnight, this.#timezone);
      return new DateTime(startOfNext - 1, this.#timezone, this.#locale);
    }

    // Sub-day units are absolute time: an hour is 3600 s even across a DST change
    const nextUnit: DurationObject =
      unit === 'hour' ? { hours: 1 } : unit === 'minute' ? { minutes: 1 } : { seconds: 1 };

    const startOfNext = this.startOf(unit).add(nextUnit);
    return new DateTime(startOfNext.valueOf() - 1, this.#timezone, this.#locale);
  }

  /** True if this DateTime falls on today's date in its own timezone. */
  isToday(): boolean {
    const now = new DateTime(Date.now(), this.#timezone);
    return this.isSame(now, 'day');
  }

  /** True if this DateTime falls on tomorrow's date in its own timezone. */
  isTomorrow(): boolean {
    const tomorrow = new DateTime(Date.now(), this.#timezone).add({ days: 1 });
    return this.isSame(tomorrow, 'day');
  }

  /** True if this DateTime falls on yesterday's date in its own timezone. */
  isYesterday(): boolean {
    const yesterday = new DateTime(Date.now(), this.#timezone).subtract({ days: 1 });
    return this.isSame(yesterday, 'day');
  }

  /** True if weekday is Saturday (6) or Sunday (7). */
  isWeekend(): boolean {
    return this.weekday >= 6;
  }

  /** True if weekday is Monday–Friday (1–5). */
  isWeekday(): boolean {
    return this.weekday <= 5;
  }

  /** Clamp to [min, max] by absolute timestamp. */
  clamp(min: DateTime, max: DateTime): DateTime {
    if (this.#timestamp <= min.#timestamp) return min;
    if (this.#timestamp >= max.#timestamp) return max;
    return this;
  }

  /** Create a shallow copy (useful for mutation-heavy code migration). */
  clone(): DateTime {
    return new DateTime(this.#timestamp, this.#timezone, this.#locale);
  }

  /** True if same calendar day (ignores time/timezone). */
  isSameDay(other: DateTime): boolean {
    return this.year === other.year && this.month === other.month && this.day === other.day;
  }

  /** Number of whole days between this and another date (positive if other is later). */
  daysUntil(other: DateTime): number {
    const thisDay = this.startOf('day').valueOf();
    const otherDay = other.setTimezone(this.#timezone).startOf('day').valueOf();
    return Math.round((otherDay - thisDay) / 86400000);
  }

  /**
   * Number of ISO 8601 weeks in this instance's year (52 or 53).
   * Dec 28 always belongs to the last ISO week of its calendar year.
   */
  get weeksInYear(): number {
    const y = this.#wallClock.year;
    const dec28 = new Date(Date.UTC(y, 11, 28));
    const dow = (dec28.getUTCDay() + 6) % 7;
    dec28.setUTCDate(dec28.getUTCDate() - dow + 3);
    const jan4 = new Date(Date.UTC(y, 0, 4));
    const jan4dow = (jan4.getUTCDay() + 6) % 7;
    jan4.setUTCDate(jan4.getUTCDate() - jan4dow + 3);
    return Math.round((dec28.getTime() - jan4.getTime()) / (7 * 86400000)) + 1;
  }

  isValid(): boolean {
    // biome-ignore lint/suspicious/noGlobalIsNan: global isNaN coerces strings, which is relied upon here
    // biome-ignore lint/suspicious/noGlobalIsFinite: global isFinite coerces strings, which is relied upon here
    return !isNaN(this.#timestamp) && isFinite(this.#timestamp);
  }

  toString(): string {
    return this.toISO();
  }

  toJSON(): string {
    return this.toISO();
  }

  valueOf(): number {
    return this.#timestamp;
  }
}
