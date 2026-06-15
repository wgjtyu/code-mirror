export const buildInfo = {
  commit: import.meta.env.VITE_CODE_MIRROR_COMMIT || "dev",
  buildTime: import.meta.env.VITE_CODE_MIRROR_BUILD_TIME || "unknown",
};

export function formatBuildTime(value: string) {
  if (!value || value === "unknown") return "unknown";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toISOString().replace("T", " ").replace(".000Z", " UTC");
}
