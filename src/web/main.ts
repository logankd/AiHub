import { installKeys } from './keys.ts';
import { setUpEnableButton } from './notifications.ts';
import { setUpInstallButton } from './shell/install.ts';
import { startBadgePoll } from './shell/poller.ts';
import { startAppBar } from './shell/appBar.ts';
import { startNeedsPoll } from './shell/needsBadge.ts';
import { renderRail } from './shell/rail.ts';
import { startRouter } from './shell/router.ts';
import { isPhoneShell } from './phone/remoteMode.ts';
import { openPeek } from './shared/peek.ts';
import { applyTheme, loadTheme, readCachedTheme } from './shared/theme.ts';
import { registerPeek } from './shared/triage.ts';
import { agentsView } from './views/agents.ts';
import { inboxView } from './views/inbox.ts';
import { ledgerView } from './views/ledger.ts';
import { meetingsView } from './views/meetings.ts';
import { needsView } from './views/needs.ts';
import { settingsView } from './views/settings.ts';
import { slackView } from './views/slack.ts';
import { spendView } from './views/spend.ts';
import { storiesView } from './views/stories.ts';
import { tasksView } from './views/tasks.ts';
import { todayView } from './views/today.ts';

const views = [needsView, todayView, meetingsView, agentsView, storiesView, inboxView, slackView, tasksView, spendView, settingsView, ledgerView];

function startDesk(): void {
  applyTheme(readCachedTheme());
  void loadTheme();
  renderRail();
  if (document.querySelector('#needs-view') === null) {
    const needsSection = document.createElement('section');
    needsSection.id = 'needs-view';
    needsSection.dataset.view = 'needs';
    needsSection.hidden = true;
    document.querySelector('#views')?.prepend(needsSection);
  }

  for (const view of views) {
    view.mount(document.querySelector<HTMLElement>(`#${view.route}-view`)!);
  }

  startRouter(views);
  startBadgePoll();
  startNeedsPoll();
  registerPeek(openPeek);
  installKeys();
  startAppBar();
  setUpInstallButton();
  setUpEnableButton();
}

if (isPhoneShell()) {
  void import('./phone/start.ts').then(module => module.startPhone());
} else {
  startDesk();
}
