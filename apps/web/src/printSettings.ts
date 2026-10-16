export type PrintMarginSide = "top" | "right" | "bottom" | "left";
export type PrintMarginsMm = Record<PrintMarginSide, number>;

export const PRINT_MIN_MARGIN_MM = 0;
export const PRINT_MAX_MARGIN_MM = 40;
export const PRINT_DEFAULT_MARGIN_MM = 18;

export const PRINT_MARGIN_SIDES: readonly PrintMarginSide[] = ["top", "right", "bottom", "left"];

export function defaultPrintMarginsMm(): PrintMarginsMm {
  return {
    top: PRINT_DEFAULT_MARGIN_MM,
    right: PRINT_DEFAULT_MARGIN_MM,
    bottom: PRINT_DEFAULT_MARGIN_MM,
    left: PRINT_DEFAULT_MARGIN_MM,
  };
}

export function clampPrintMarginMm(value: unknown, fallback = PRINT_DEFAULT_MARGIN_MM): number {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.min(PRINT_MAX_MARGIN_MM, Math.max(PRINT_MIN_MARGIN_MM, Math.round(value)))
    : fallback;
}

// fallback 为缺失或无效的边距兜底。调用方传入当前边距，即可只更新一条边，
// 而不重置其余三条。
export function normalizePrintMarginsMm(value: unknown, fallback: PrintMarginsMm = defaultPrintMarginsMm()): PrintMarginsMm {
  const record = value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
  const margins = {} as PrintMarginsMm;
  for (const side of PRINT_MARGIN_SIDES) {
    margins[side] = clampPrintMarginMm(record[side], fallback[side]);
  }
  return margins;
}
