/** The circle colours a group can have. Keep in step with latte_finance_mobile/src/lib/groupStyle.ts. */
export const GROUP_COLORS = [
  "#FFE3E3", "#FFE8CC", "#FFF3BF", "#D3F9D8", "#C3FAE8", "#C5F6FA", "#D0EBFF", "#DBE4FF", "#E5DBFF", "#F3D9FA", "#FFDEEB", "#F1F3F5",
  "#FFC9C9", "#FFD8A8", "#FFEC99", "#B2F2BB", "#96F2D7", "#99E9F2", "#A5D8FF", "#BAC8FF", "#D0BFFF", "#EEBEFA", "#FCC2D7", "#E9ECEF",
  "#FF8787", "#FFA94D", "#FFD43B", "#69DB7C", "#38D9A9", "#3BC9DB", "#4DABF7", "#748FFC", "#9775FA", "#DA77F2", "#F783AC", "#CED4DA",
] as const;

export const isGroupColor = (v: unknown): v is (typeof GROUP_COLORS)[number] => GROUP_COLORS.some((c) => c === v);
