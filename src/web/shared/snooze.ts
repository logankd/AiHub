import { showCustom } from './dialog.ts';
import { createElement } from './dom.ts';

interface SnoozeChoice {
  label: string;
  untilTime: string;
}

const millisecondsPerHour = 3600000;
const snoozeHour = 9;

function buildSnoozeChoices(now: Date): SnoozeChoice[] {
  const tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, snoozeHour);
  const daysUntilMonday = (8 - now.getDay()) % 7 || 7;
  const nextMonday = new Date(now.getFullYear(), now.getMonth(), now.getDate() + daysUntilMonday, snoozeHour);
  return [
    { label: '1 hour', untilTime: new Date(now.getTime() + millisecondsPerHour).toISOString() },
    { label: 'Tomorrow 09:00', untilTime: tomorrow.toISOString() },
    { label: 'Next Monday 09:00', untilTime: nextMonday.toISOString() },
  ];
}

export function askForSnoozeTime(): Promise<string | undefined> {
  return showCustom<string | undefined>((dialogElement, finish) => {
    dialogElement.append(createElement('div', 'dialog-title', 'Snooze until'));
    const choicesElement = createElement('div', 'dialog-actions');
    for (const choice of buildSnoozeChoices(new Date())) {
      const choiceButton = createElement('button', 'dialog-ok', choice.label) as HTMLButtonElement;
      choiceButton.type = 'button';
      choiceButton.addEventListener('click', () => finish(choice.untilTime));
      choicesElement.append(choiceButton);
    }

    const cancelButton = createElement('button', 'dialog-cancel', 'Cancel') as HTMLButtonElement;
    cancelButton.type = 'button';
    cancelButton.addEventListener('click', () => finish(undefined));
    choicesElement.append(cancelButton);
    dialogElement.append(choicesElement);
  }, undefined);
}
