import type { MergedTask } from '../../shared/hubApi.ts';

export type TaskStateChip = 'open' | 'snoozed' | 'done' | 'all';
export type TaskSourceChip = MergedTask['sourceLabel'];

interface TaskFilter {
  state: TaskStateChip;
  source: TaskSourceChip | undefined;
}

export function filterTaskRows(tasks: MergedTask[], filter: TaskFilter): MergedTask[] {
  return tasks.filter(task => {
    const isStateMatch = filter.state === 'all' || task.state === filter.state;
    const isSourceMatch = filter.source === undefined || task.sourceLabel === filter.source;
    return isStateMatch && isSourceMatch;
  });
}
