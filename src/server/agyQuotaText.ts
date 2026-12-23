export const quotaErrorPattern = /ResourceExhausted|RESOURCE_EXHAUSTED|HTTP 429|code 429|quota reached/i;

export function readQuotaResetTime(text: string, from: Date): string | undefined {
  const match = /Resets in (?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?/.exec(text);
  if (match === null) {
    return undefined;
  }

  const seconds = Number(match[1] ?? 0) * 3600 + Number(match[2] ?? 0) * 60 + Number(match[3] ?? 0);
  return new Date(from.getTime() + seconds * 1000).toISOString();
}
