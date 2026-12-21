export type CallerKind = 'desk' | 'phone';

interface LocalsHolder {
  locals: Record<string, unknown>;
}

export function readCallerKind(response: LocalsHolder): CallerKind {
  return response.locals.callerKind === 'phone' ? 'phone' : 'desk';
}

export function setCallerKind(response: LocalsHolder, kind: CallerKind): void {
  response.locals.callerKind = kind;
}
