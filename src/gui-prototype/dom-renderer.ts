import type { UiNode } from "./view.js";

const renderedAttributeKeys = new WeakMap<HTMLElement, Set<string>>();

function mountNode(document: Document, view: UiNode): HTMLElement {
  const element = document.createElement(view.tag);
  patchAttributes(element, view.attrs);
  if (view.text !== undefined) {
    element.textContent = view.text;
  }
  for (const child of view.children ?? []) {
    element.append(mountNode(document, child));
  }
  return element;
}

function patchNode(
  document: Document,
  element: HTMLElement,
  view: UiNode,
): HTMLElement {
  if (element.tagName.toLowerCase() !== view.tag) {
    return mountNode(document, view);
  }
  patchAttributes(element, view.attrs);
  if (view.text !== undefined) {
    if (element.textContent !== view.text) {
      element.textContent = view.text;
    }
    return element;
  }
  patchChildren(document, element, view.children ?? []);
  return element;
}

function patchAttributes(
  element: HTMLElement,
  attrs: UiNode["attrs"],
): void {
  const next = attrs ?? {};
  const nextKeys = new Set(Object.keys(next));
  const previousKeys = renderedAttributeKeys.get(element) ?? new Set<string>();
  for (const key of previousKeys) {
    if (nextKeys.has(key)) continue;
    if (key === "value" && element.tagName.toLowerCase() === "textarea") {
      (element as HTMLTextAreaElement).value = "";
    } else {
      element.removeAttribute(key);
      if (key === "disabled" && "disabled" in element) {
        (element as HTMLButtonElement).disabled = false;
      }
      if (key === "checked" && "checked" in element) {
        (element as HTMLInputElement).checked = false;
      }
    }
  }
  for (const [key, value] of Object.entries(next)) {
    if (key === "value" && element.tagName.toLowerCase() === "textarea") {
      const textarea = element as HTMLTextAreaElement;
      if (textarea.value !== value) textarea.value = value;
    } else if (key === "disabled" && "disabled" in element) {
      (element as HTMLButtonElement).disabled = true;
    } else if (key === "checked" && "checked" in element) {
      (element as HTMLInputElement).checked = true;
      if (!element.hasAttribute(key)) element.setAttribute(key, value);
    } else if (element.getAttribute(key) !== value) {
      element.setAttribute(key, value);
    }
  }
  renderedAttributeKeys.set(element, nextKeys);
}

function patchChildren(
  document: Document,
  parent: HTMLElement,
  views: readonly UiNode[],
): void {
  if (parent.childNodes.length !== parent.children.length) {
    parent.textContent = "";
  }
  const existing = Array.from(parent.children) as HTMLElement[];
  const keyed = new Map<string, HTMLElement>();
  for (const child of existing) {
    const key = elementKey(child);
    if (key !== undefined && !keyed.has(key)) keyed.set(key, child);
  }
  const retained = new Set<HTMLElement>();
  for (const [index, view] of views.entries()) {
    const key = viewKey(view);
    const keyedCandidate = key === undefined ? undefined : keyed.get(key);
    const reusable =
      (keyedCandidate !== undefined && !retained.has(keyedCandidate)
        ? keyedCandidate
        : undefined) ??
      existing.find(
        (candidate) =>
          !retained.has(candidate) &&
          elementKey(candidate) === undefined &&
          candidate.tagName.toLowerCase() === view.tag,
      );
    const child = reusable
      ? patchNode(document, reusable, view)
      : mountNode(document, view);
    retained.add(child);
    const current = parent.children[index] as HTMLElement | undefined;
    if (current !== child) parent.insertBefore(child, current ?? null);
  }
  for (const child of existing) {
    if (!retained.has(child)) child.remove();
  }
}

function viewKey(view: UiNode): string | undefined {
  return view.attrs?.["data-render-key"] ?? view.attrs?.id;
}

function elementKey(element: HTMLElement): string | undefined {
  return (
    element.getAttribute("data-render-key") ??
    element.getAttribute("id") ??
    undefined
  );
}

export function mountGuiView(root: HTMLElement, view: UiNode): void {
  const current = root.firstElementChild as HTMLElement | null;
  if (current === null || current.tagName.toLowerCase() !== view.tag) {
    root.replaceChildren(mountNode(root.ownerDocument, view));
    return;
  }
  const next = patchNode(root.ownerDocument, current, view);
  if (next !== current) root.replaceChildren(next);
  for (const extra of Array.from(root.children).slice(1)) extra.remove();
}
