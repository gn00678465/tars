/** A time from the local end or the relay, in the phone's own time zone. */
export const timeText = (ms: number) => new Date(ms).toLocaleString("zh-TW", { hour12: false });

const DAY_MS = 86_400_000;
const two = (n: number) => String(n).padStart(2, "0");

/**
 * A list entry's time, as the prototype's list: 14:02 today, 昨天, 11-17 before that, with the
 * year once it is another year's. Days are the phone's own.
 */
export function listTime(ms: number, now: number): string {
  const d = new Date(ms);
  const n = new Date(now);
  const day = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  // Rounded: a day with a clock change is not 24 hours.
  const days = Math.round((day(n) - day(d)) / DAY_MS);
  if (days === 0) return `${two(d.getHours())}:${two(d.getMinutes())}`;
  if (days === 1) return "昨天";
  const md = `${two(d.getMonth() + 1)}-${two(d.getDate())}`;
  return d.getFullYear() === n.getFullYear() ? md : `${d.getFullYear()}-${md}`;
}

/** An approval's time left, as the prototype's countdown: 剩餘 09:08. */
export function leftText(ms: number): string {
  if (ms <= 0) return "已到期";
  const s = Math.ceil(ms / 1000);
  return `剩餘 ${two(Math.floor(s / 60))}:${two(s % 60)}`;
}

/** Hour and minute on this device's clock, as the prototype's tags write a time (13:14). */
export const clock = (ms: number) => {
  const t = new Date(ms);
  return `${String(t.getHours()).padStart(2, "0")}:${String(t.getMinutes()).padStart(2, "0")}`;
};

/** The last 8 characters, as tars serve status and the notification show an id. */
export const shortId = (id: string) => id.slice(-8);

/** Month, day and minute: enough to tell two conversations apart in a card's header. */
export const shortTime = (ms: number) =>
  new Date(ms).toLocaleString("zh-TW", {
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });

/**
 * HH:MM of a time the local end gave (an item's or a turn's `at`), in the local end's time zone
 * from status (M5-D7); the browser's own when the local end does not say one.
 */
export function hhmm(ms: number, timeZone?: string): string {
  const options: Intl.DateTimeFormatOptions = { hour: "2-digit", minute: "2-digit", hour12: false };
  try {
    return new Intl.DateTimeFormat("zh-TW", {
      ...options,
      ...(timeZone === undefined ? {} : { timeZone }),
    }).format(ms);
  } catch {
    // A zone this browser does not know: its own.
    return new Intl.DateTimeFormat("zh-TW", options).format(ms);
  }
}

/** A turn's length as the turn row writes it: 42s, 3m 05s, 1h 02m. */
export function duration(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${two(s % 60)}s`;
  return `${Math.floor(s / 3600)}h ${two(Math.floor((s % 3600) / 60))}m`;
}

/** A countdown as the card's foot writes it: mm:ss. */
export function mmss(ms: number): string {
  const s = Math.max(0, Math.ceil(ms / 1000));
  return `${two(Math.floor(s / 60))}:${two(s % 60)}`;
}
