export function formatCalendarTime(value?: number, referenceTime = Date.now()) {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  const referenceDate = new Date(referenceTime);
  const pad = (part: number) => String(part).padStart(2, "0");
  const time = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
  const monthDay = `${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  const dateLabel = date.getFullYear() === referenceDate.getFullYear() ? monthDay : `${date.getFullYear()}-${monthDay}`;
  const absoluteTime = `${dateLabel} ${time}`;
  const calendarDayDifference = (
    Date.UTC(referenceDate.getFullYear(), referenceDate.getMonth(), referenceDate.getDate())
    - Date.UTC(date.getFullYear(), date.getMonth(), date.getDate())
  ) / 86_400_000;
  if (calendarDayDifference === 0) return time;
  if (calendarDayDifference === 1) return `昨天 ${time}`;
  if (calendarDayDifference === 2) return `前天 ${time}`;
  return absoluteTime;
}

export function formatLocalTime(value: number | Date, options?: { seconds?: boolean }): string {
  if (typeof value === "number" && (!Number.isFinite(value) || value <= 0)) return "";
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  return new Intl.DateTimeFormat(undefined, {
    hour: "2-digit",
    minute: "2-digit",
    ...(options?.seconds ? { second: "2-digit" } : {}),
    hourCycle: "h23",
  }).format(date);
}

export function formatLocalDateTime(value: number | Date, options?: { seconds?: boolean }): string {
  if (typeof value === "number" && (!Number.isFinite(value) || value <= 0)) return "";
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  return new Intl.DateTimeFormat(undefined, {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    ...(options?.seconds ? { second: "2-digit" } : {}),
    hourCycle: "h23",
  }).format(date);
}
