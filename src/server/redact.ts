const redactedText = '[redacted]';
const secretPatterns = [
  /\b(?:sk-|ghp_|gho_|xox[a-z]-|eyJ)[A-Za-z0-9_.-]{8,}/g,
  /\bAKIA[A-Z0-9]{16}\b/g,
  /(?<![A-Za-z0-9])[A-Za-z0-9_]*(?:key|password|pwd|secret|token)\s*[=:]\s*\S+/gi,
  /["'][A-Za-z0-9_-]*(?:key|password|pwd|secret|token)["']\s*:\s*(?:"[^"]*"|'[^']*'|[^\s,}]+)/gi,
  /\bBearer\s+\S+/gi,
  /\b[A-Za-z][A-Za-z0-9+.-]*:\/\/[^\s/:@]+:[^\s/@]+@\S+/g,
  /\bServer=[^;\s]+;[^\s]*(?:Password|Pwd)=[^;\s]+;?/gi,
];
const longRunPattern = /[A-Za-z0-9+/_]{32,}/g;
const adoPatPattern = /(?<![A-Za-z0-9])(?=[a-z0-9]*[a-z])(?=[a-z0-9]*[0-9])[a-z0-9]{52}(?![A-Za-z0-9])/g;
const base62RunPattern = /(?<![A-Za-z0-9])[A-Za-z0-9]{84}(?![A-Za-z0-9])/g;

export function redactSecrets(text: string): string {
  let redacted = text;
  for (const secretPattern of secretPatterns) {
    redacted = redacted.replace(secretPattern, redactedText);
  }

  redacted = redacted.replace(adoPatPattern, redactedText).replace(base62RunPattern, redactedText);

  return redacted.replace(longRunPattern, run => (/[a-z]/.test(run) && /[A-Z]/.test(run) && /[0-9]/.test(run) ? redactedText : run));
}
