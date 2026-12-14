import type { LedgerData } from '../../../server/ledger.ts';
import { createElement } from '../../shared/dom.ts';
import { sizeOrder } from './filter.ts';
import type { LedgerSummary } from './filter.ts';

export interface HeaderHandlers {
  onRefresh(): void;
  onShowList(list: 'outstanding' | 'done'): void;
  onShowFlag(list: 'outstanding' | 'done', flag: string): void;
}

interface StatButton {
  count: number;
  label: string;
  className: string;
  onClick(): void;
}

function createSummaryLine(summary: LedgerSummary): string {
  const sizeText = sizeOrder.map(size => `${summary.outstandingSizeCounts[size]} ${size}`).join(', ');
  const largestText = summary.largestCategory === undefined ? '' : ` The largest group is ${summary.largestCategory.name} (${summary.largestCategory.count} rows).`;
  const sinceText = summary.earliestDoneDate === '' ? 'Done' : `Done since ${summary.earliestDoneDate}`;
  return `TL;DR. Outstanding by size: ${sizeText}.${largestText} ${sinceText}: ${summary.doneCount} rows, ${summary.notBuiltCount} of them dropped, folded or split rather than built.`;
}

export function renderHeader(headerElement: HTMLElement, data: LedgerData, summary: LedgerSummary, handlers: HeaderHandlers): void {
  const refreshButton = createElement('button', 'ledger-refresh', 'Refresh');
  refreshButton.setAttribute('type', 'button');
  refreshButton.addEventListener('click', handlers.onRefresh);
  const titleRowElement = createElement('div', 'ledger-title-row');
  titleRowElement.append(
    createElement('h1', 'ledger-title', 'Feature Ledger'),
    createElement('span', 'ledger-parsed', `Parsed ${new Date(data.parsedAt).toLocaleString()} from ${data.folder === '' ? 'no folder' : data.folder}`),
    refreshButton,
  );
  const statButtons: StatButton[] = [
    { count: summary.outstandingCount, label: 'outstanding', className: '', onClick: () => handlers.onShowList('outstanding') },
    { count: summary.readyCount, label: 'ready to start', className: ' is-ready', onClick: () => handlers.onShowFlag('outstanding', 'ready') },
    { count: summary.blockedCount, label: 'blocked by another item', className: ' is-blocked', onClick: () => handlers.onShowFlag('outstanding', 'blocked') },
    { count: summary.pickCount, label: 'top picks', className: '', onClick: () => handlers.onShowFlag('outstanding', 'pick') },
    { count: summary.doneCount, label: 'done', className: '', onClick: () => handlers.onShowList('done') },
    { count: summary.owedCount, label: 'done, live check owed', className: ' is-owed', onClick: () => handlers.onShowFlag('done', 'owed') },
  ];
  const statsElement = createElement('div', 'ledger-stats');
  for (const stat of statButtons) {
    const statElement = createElement('button', `ledger-stat${stat.className}`);
    statElement.setAttribute('type', 'button');
    statElement.append(createElement('b', 'ledger-stat-count', String(stat.count)), createElement('span', 'ledger-stat-label', stat.label));
    statElement.addEventListener('click', stat.onClick);
    statsElement.append(statElement);
  }

  headerElement.replaceChildren(titleRowElement, statsElement, createElement('p', 'ledger-summary-line', createSummaryLine(summary)));
}
