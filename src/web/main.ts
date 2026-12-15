import { installKeys } from './keys.ts';
import { setUpEnableButton } from './notifications.ts';
import { setUpInstallButton } from './shell/install.ts';
import { startBadgePoll } from './shell/poller.ts';
import { renderRail } from './shell/rail.ts';
import { startRouter } from './shell/router.ts';
import { agentsView } from './views/agents.ts';
import { inboxView } from './views/inbox.ts';
import { ledgerView } from './views/ledger.ts';
import { meetingsView } from './views/meetings.ts';
import { settingsView } from './views/settings.ts';
import { slackView } from './views/slack.ts';
import { spendView } from './views/spend.ts';
import { storiesView } from './views/stories.ts';
import { tasksView } from './views/tasks.ts';
import { todayView } from './views/today.ts';

const views = [todayView, meetingsView, agentsView, storiesView, inboxView, slackView, tasksView, spendView, settingsView, ledgerView];

renderRail();
for (const view of views) {
  view.mount(document.querySelector<HTMLElement>(`#${view.route}-view`)!);
}

startRouter(views);
startBadgePoll();
installKeys();
setUpInstallButton();
setUpEnableButton();
