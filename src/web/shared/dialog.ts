import { createElement } from './dom.ts';

interface FormField {
  name: string;
  label: string;
  kind: 'text' | 'select';
  value?: string;
  options?: string[];
  optionLabels?: Record<string, string>;
  suggestions?: string[];
  isDisabled?: boolean;
  isRequired?: boolean;
}

interface FormOptions {
  submitLabel: string;
}

interface ConfirmOptions {
  confirmLabel?: string;
}

type CustomBuilder<TResult> = (dialogElement: HTMLDialogElement, finish: (result: TResult) => void) => void;

let queue: Promise<unknown> = Promise.resolve();

function enqueue<TResult>(open: () => Promise<TResult>): Promise<TResult> {
  const result = queue.then(open);
  queue = result.catch(() => undefined);
  return result;
}

export function showCustom<TResult>(build: CustomBuilder<TResult>, cancelResult: TResult): Promise<TResult> {
  return enqueue(() => new Promise<TResult>(resolve => {
    const dialogElement = document.createElement('dialog');
    dialogElement.className = 'app-dialog';
    let result = cancelResult;
    build(dialogElement, finishedResult => {
      result = finishedResult;
      dialogElement.close();
    });
    dialogElement.addEventListener('click', clickEvent => {
      const bounds = dialogElement.getBoundingClientRect();
      const isOutside = clickEvent.clientX < bounds.left || clickEvent.clientX > bounds.right || clickEvent.clientY < bounds.top || clickEvent.clientY > bounds.bottom;
      if (clickEvent.target === dialogElement && isOutside) {
        dialogElement.close();
      }
    });
    dialogElement.addEventListener('close', () => {
      dialogElement.remove();
      resolve(result);
    });
    document.body.append(dialogElement);
    dialogElement.showModal();
  }));
}

function createButtonRow(...buttons: HTMLElement[]): HTMLElement {
  const rowElement = createElement('div', 'dialog-actions');
  rowElement.append(...buttons);
  return rowElement;
}

export function showAlert(text: string): Promise<void> {
  return showCustom<void>((dialogElement, finish) => {
    const okButton = createElement('button', 'dialog-ok pill-button is-primary', 'OK') as HTMLButtonElement;
    okButton.addEventListener('click', () => finish());
    dialogElement.append(createElement('div', 'dialog-text', text), createButtonRow(okButton));
  }, undefined);
}

export function showConfirm(text: string, options: ConfirmOptions = {}): Promise<boolean> {
  return showCustom<boolean>((dialogElement, finish) => {
    const confirmButton = createElement('button', 'dialog-ok pill-button is-primary', options.confirmLabel ?? 'OK') as HTMLButtonElement;
    const cancelButton = createElement('button', 'dialog-cancel ghost-button', 'Cancel') as HTMLButtonElement;
    confirmButton.addEventListener('click', () => finish(true));
    cancelButton.addEventListener('click', () => finish(false));
    dialogElement.append(createElement('div', 'dialog-text', text), createButtonRow(cancelButton, confirmButton));
  }, false);
}

function createFieldControl(field: FormField, datalistId: string): HTMLInputElement | HTMLSelectElement {
  if (field.kind === 'select') {
    const selectElement = document.createElement('select');
    for (const option of field.options ?? []) {
      const optionElement = document.createElement('option');
      optionElement.value = option;
      optionElement.textContent = field.optionLabels?.[option] ?? option;
      selectElement.append(optionElement);
    }

    selectElement.value = field.value ?? '';
    selectElement.disabled = field.isDisabled === true;
    return selectElement;
  }

  const inputElement = document.createElement('input');
  inputElement.type = 'text';
  inputElement.value = field.value ?? '';
  inputElement.required = field.isRequired === true;
  inputElement.disabled = field.isDisabled === true;
  if (field.suggestions !== undefined) {
    inputElement.setAttribute('list', datalistId);
  }

  return inputElement;
}

export function showForm<TResult extends Record<string, string>>(title: string, fields: FormField[], options: FormOptions): Promise<TResult | undefined> {
  return showCustom<TResult | undefined>((dialogElement, finish) => {
    const formElement = document.createElement('form');
    formElement.className = 'dialog-form';
    formElement.append(createElement('div', 'dialog-title', title));
    const controls = new Map<string, HTMLInputElement | HTMLSelectElement>();
    for (const [fieldIndex, field] of fields.entries()) {
      const datalistId = `dialog-suggestions-${fieldIndex}`;
      const control = createFieldControl(field, datalistId);
      controls.set(field.name, control);
      const labelElement = createElement('label', 'dialog-field', field.label);
      labelElement.append(control);
      formElement.append(labelElement);
      if (field.suggestions !== undefined) {
        const datalistElement = document.createElement('datalist');
        datalistElement.id = datalistId;
        for (const suggestion of field.suggestions) {
          const optionElement = document.createElement('option');
          optionElement.value = suggestion;
          datalistElement.append(optionElement);
        }

        formElement.append(datalistElement);
      }
    }

    const cancelButton = createElement('button', 'dialog-cancel ghost-button', 'Cancel') as HTMLButtonElement;
    cancelButton.type = 'button';
    cancelButton.addEventListener('click', () => finish(undefined));
    const submitButton = createElement('button', 'dialog-ok pill-button is-primary', options.submitLabel) as HTMLButtonElement;
    submitButton.type = 'submit';
    formElement.append(createButtonRow(cancelButton, submitButton));
    formElement.addEventListener('submit', submitEvent => {
      submitEvent.preventDefault();
      const values: Record<string, string> = {};
      for (const [name, control] of controls) {
        values[name] = control.value;
      }

      finish(values as TResult);
    });
    dialogElement.append(formElement);
  }, undefined);
}
