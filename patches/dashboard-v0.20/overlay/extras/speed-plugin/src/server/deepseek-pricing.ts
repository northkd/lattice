// Verified 2026-10-17: https://api-docs.deepseek.com/zh-cn/quick_start/pricing/
// Holiday dates: https://www.gov.cn/gongbao/2025/issue_12406/202511/content_7048922.html
const HOLIDAYS: Record<number, readonly (readonly [string, string])[]> = {
  2026: [
    ["2026-01-01", "2026-01-03"],
    ["2026-02-15", "2026-02-23"],
    ["2026-04-04", "2026-04-06"],
    ["2026-05-01", "2026-05-05"],
    ["2026-06-19", "2026-06-21"],
    ["2026-09-25", "2026-09-27"],
    ["2026-10-01", "2026-10-07"],
  ],
};
const DIRECT_NAMES = new Set([
  "deepseek-flash",
  "deepseek-v4-flash",
  "deepseek-v4-flash-vision-exp",
  "deepseek-v4-pro",
]);

/** Current official schedule; completion time is our estimate unless the log specifies a tier. */
export function deepseekMultiplier(
  provider: string,
  normalizedModel: string,
  completedAt: number,
  reportedPeriod?: "peak" | "offPeak",
): number | undefined {
  const direct =
    (provider === "cliproxy" &&
      (normalizedModel === "deepseek-v4-flash-vision-exp" ||
        normalizedModel === "deepseek-v4-pro")) ||
    (provider === "deepseek" && DIRECT_NAMES.has(normalizedModel));
  if (!direct) return 1;
  if (reportedPeriod) return reportedPeriod === "offPeak" ? 0.5 : 1;
  const time = new Date(completedAt);
  const weekday = time.getUTCDay();
  const minutes = time.getUTCHours() * 60 + time.getUTCMinutes();
  // UTC 01–04 / 06–10 == Beijing 09–12 / 14–18; dates coincide inside these windows.
  const peakWindow =
    weekday >= 1 &&
    weekday <= 5 &&
    ((minutes >= 60 && minutes < 240) || (minutes >= 360 && minutes < 600));
  if (!peakWindow) return 0.5;
  const holidays = HOLIDAYS[time.getUTCFullYear()];
  if (!holidays) return undefined; // An unverified holiday calendar must not create a false peak charge.
  const date = time.toISOString().slice(0, 10);
  return holidays.some(([from, to]) => date >= from && date <= to) ? 0.5 : 1;
}

export interface RateFactors {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

// ChongChe deepseek-v4.1-flash-1214 billing_expr (verified 2026-12-26):
// Mon-Fri 09:00-12:00 / 14:00-18:00 Asia/Shanghai => peak (p*2 + c*8 + cr*0.1);
// otherwise => off_peak (p*1 + c*4 + cr*0.02), no holiday override.
const CHONGCHE_OFF_PEAK_FACTORS: RateFactors = {
  input: 0.5,
  output: 0.5,
  cacheRead: 0.2,
  cacheWrite: 1,
};

/** Per-field off-peak scaling relative to ChongChe peak rates configured in models.json. */
export function chongcheDeepseekFactors(
  provider: string,
  normalizedModel: string,
  completedAt: number,
  reportedPeriod?: "peak" | "offPeak",
): RateFactors | undefined {
  if (
    provider !== "cliproxy" ||
    normalizedModel !== "cc-deepseek-v4.1-flash-1214"
  ) {
    return undefined;
  }
  if (reportedPeriod) {
    return reportedPeriod === "offPeak"
      ? CHONGCHE_OFF_PEAK_FACTORS
      : undefined;
  }
  const time = new Date(completedAt);
  const weekday = time.getUTCDay();
  const minutes = time.getUTCHours() * 60 + time.getUTCMinutes();
  // UTC 01–04 / 06–10 == Beijing 09–12 / 14–18; dates coincide inside these windows.
  const peakWindow =
    weekday >= 1 &&
    weekday <= 5 &&
    ((minutes >= 60 && minutes < 240) || (minutes >= 360 && minutes < 600));
  return peakWindow ? undefined : CHONGCHE_OFF_PEAK_FACTORS;
}
