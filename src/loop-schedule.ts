/** The schedules the page can edit with a day and a time. systemd accepts far more. */
export const loopDays = {
  "": "Every day",
  Mon: "Mondays",
  Tue: "Tuesdays",
  Wed: "Wednesdays",
  Thu: "Thursdays",
  Fri: "Fridays",
  Sat: "Saturdays",
  Sun: "Sundays",
} as const;
export type LoopDay = keyof typeof loopDays;

/** A systemd calendar expression as a day and a time, or null when it says more than that. */
export function parseSchedule(
  expression: string,
): { day: LoopDay; time: string } | null {
  const [, day = "", time] =
    /^(?:(Mon|Tue|Wed|Thu|Fri|Sat|Sun) )?\*-\*-\* (\d\d:\d\d)(?::00)?$/.exec(
      expression,
    ) ?? [];
  return time ? { day: day as LoopDay, time } : null;
}
export const formatSchedule = (day: LoopDay, time: string) =>
  `${day && `${day} `}*-*-* ${time}:00`;
/** "Sundays at 05:00", or the expression itself. */
export function scheduleText(expression: string) {
  const simple = parseSchedule(expression);
  return simple
    ? `${loopDays[simple.day]} at ${simple.time}`
    : expression || "No schedule";
}
