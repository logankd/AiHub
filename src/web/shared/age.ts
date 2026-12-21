export function describeAge(sinceMilliseconds: number | null, nowMilliseconds: number): string {
  if (sinceMilliseconds === null) {
    return '';
  }

  const elapsedSeconds = Math.max(0, Math.floor((nowMilliseconds - sinceMilliseconds) / 1000));
  if (elapsedSeconds < 60) {
    return `waiting ${elapsedSeconds}s`;
  }

  const elapsedMinutes = Math.floor(elapsedSeconds / 60);
  if (elapsedMinutes < 60) {
    return `waiting ${elapsedMinutes}m`;
  }

  return `waiting ${Math.floor(elapsedMinutes / 60)}h`;
}
