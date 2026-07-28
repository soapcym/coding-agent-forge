import type { UiNode } from "./view.js";

function mountNode(document: Document, view: UiNode): HTMLElement {
  const element = document.createElement(view.tag);
  for (const [key, value] of Object.entries(view.attrs ?? {})) {
    if (key === "value" && element instanceof HTMLTextAreaElement) {
      element.value = value;
    } else if (key === "disabled") {
      (element as HTMLButtonElement).disabled = true;
    } else {
      element.setAttribute(key, value);
    }
  }
  if (view.text !== undefined) {
    element.textContent = view.text;
  }
  for (const child of view.children ?? []) {
    element.append(mountNode(document, child));
  }
  return element;
}

export function mountGuiView(root: HTMLElement, view: UiNode): void {
  const next = mountNode(root.ownerDocument, view);
  root.replaceChildren(next);
}
