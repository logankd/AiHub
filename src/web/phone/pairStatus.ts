export function describePairCheckFailure(status: number): string {
  if (status === 429) {
    return 'Too many tries. Wait a minute, then reload this page.';
  }

  if (status === 403) {
    return 'The desk refused this phone for now. Reload the page or pair again.';
  }

  return `The desk answered with an error (HTTP ${status}). Reload the page to try again.`;
}
