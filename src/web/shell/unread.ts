import { postJson } from '../shared/api.ts';
import type { UnreadCounts } from '../shared/types.ts';
import type { Route } from './router.ts';

export const clearingSections: readonly string[] = ['meetings', 'tasks', 'agents', 'ledger'];

type CountsListener = (unread: UnreadCounts) => void;

let countsListener: CountsListener | undefined;
let hasLoggedMissingRoute = false;

export function listenForUnreadCounts(listener: CountsListener): void {
  countsListener = listener;
}

function logMissingRouteOnce(reason: string): void {
  if (hasLoggedMissingRoute) {
    return;
  }

  hasLoggedMissingRoute = true;
  console.debug(`AiHub: /api/ui/seen is not available (${reason}), so opening a section does not clear its badge. This is expected on a server started before this version.`);
}

export async function markSectionOpened(route: Route): Promise<void> {
  if (!clearingSections.includes(route)) {
    return;
  }

  try {
    const response = await postJson('/api/ui/seen', { section: route });
    if (!response.ok || !(response.headers.get('content-type') ?? '').includes('application/json')) {
      logMissingRouteOnce(`status ${response.status}`);
      return;
    }

    const answer = await response.json() as { unread?: UnreadCounts };
    if (answer.unread !== undefined) {
      countsListener?.(answer.unread);
    }
  } catch (error) {
    logMissingRouteOnce(String(error));
  }
}
