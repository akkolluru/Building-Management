const IST_OFFSET_MS = 330 * 60 * 1000;

const SHORT_MONTHS = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
] as const;

function pad2(value: number): string {
  return value < 10 ? `0${value}` : String(value);
}

/**
 * Deterministic Asia/Kolkata (UTC+05:30, no DST) date-time formatter.
 * Produces identical ASCII output in Node.js SSR and all browsers (avoiding
 * ICU `am`/`AM` and `\u202f` narrow no-break space hydration mismatches).
 */
export function formatDeterministicIstDateTime(
  date: Date,
  options: { includeSeconds?: boolean } = {},
): string {
  const ist = new Date(date.getTime() + IST_OFFSET_MS);
  const day = pad2(ist.getUTCDate());
  const month = SHORT_MONTHS[ist.getUTCMonth()] ?? 'Jan';
  const year = ist.getUTCFullYear();
  const rawHours = ist.getUTCHours();
  const period = rawHours >= 12 ? 'PM' : 'AM';
  const hour12 = pad2(rawHours % 12 === 0 ? 12 : rawHours % 12);
  const minute = pad2(ist.getUTCMinutes());

  if (options.includeSeconds) {
    const second = pad2(ist.getUTCSeconds());
    return `${day} ${month} ${year}, ${hour12}:${minute}:${second} ${period}`;
  }

  return `${day} ${month} ${year}, ${hour12}:${minute} ${period}`;
}

/**
 * Deterministic Asia/Kolkata 24-hour `HH:MM` formatter (hydration-safe).
 */
export function formatDeterministicIstTime24(date: Date): string {
  const ist = new Date(date.getTime() + IST_OFFSET_MS);
  return `${pad2(ist.getUTCHours())}:${pad2(ist.getUTCMinutes())}`;
}
