import { describe, expect, it } from "vitest";

import { buildCoreGuiView } from "../src/gui-prototype/core-view.js";
import { createCoreGuiState } from "../src/gui-prototype/core-state.js";
import { mountGuiView } from "../src/gui-prototype/dom-renderer.js";
import {
  serializeGuiViewForTest,
  type UiNode,
} from "../src/gui-prototype/view.js";

describe("GUI keyed DOM renderer", () => {
  it("keeps the active draft and timeline nodes across poll-like renders", () => {
    const document = new FakeDocument();
    const root = document.createElement("div");
    mountGuiView(asElement(root), rendererFixture("draft", false));

    const textarea = findByAttribute(root, "id", "task-input");
    const timeline = findByAttribute(
      root,
      "data-render-key",
      "timeline-session-a",
    );
    textarea.focus();
    textarea.selectionStart = 2;
    textarea.selectionEnd = 4;
    timeline.scrollTop = 37;

    mountGuiView(asElement(root), rendererFixture("draft", true));

    const nextTextarea = findByAttribute(root, "id", "task-input");
    const nextTimeline = findByAttribute(
      root,
      "data-render-key",
      "timeline-session-a",
    );
    expect(nextTextarea).toBe(textarea);
    expect(nextTimeline).toBe(timeline);
    expect(document.activeElement).toBe(textarea);
    expect(textarea.value).toBe("draft");
    expect(textarea.selectionStart).toBe(2);
    expect(textarea.selectionEnd).toBe(4);
    expect(timeline.scrollTop).toBe(37);
    expect(root.replaceChildrenCalls).toBe(1);
    expect(findByAttribute(root, "data-role", "send").disabled).toBe(false);
  });
});

describe("provider-aware empty session copy", () => {
  it.each([
    [
      "offline_fake" as const,
      "输入任务以运行离线 FakeModel。",
      "输入任务以运行 MiniMax live；真实请求可能产生费用。",
    ],
    [
      "minimax_live" as const,
      "输入任务以运行 MiniMax live；真实请求可能产生费用。",
      "输入任务以运行离线 FakeModel。",
    ],
    [
      "deepseek_live" as const,
      "输入任务以运行 DeepSeek V4 Flash live；真实请求可能产生费用。",
      "输入任务以运行 MiniMax live；真实请求可能产生费用。",
    ],
  ])("renders %s without stale provider copy", (providerMode, expected, stale) => {
    const session = {
      sessionId: `session-${providerMode}`,
      status: "idle" as const,
      providerMode,
    };
    const state = createCoreGuiState({
      selectedProjectId: "project-a",
      projects: [
        {
          projectId: "project-a",
          grantId: "grant-a",
          displayName: "Project A",
          authorization: "granted",
          selected: true,
          selectedSessionId: session.sessionId,
          session,
          sessions: [session],
        },
      ],
    });
    const html = serializeGuiViewForTest(buildCoreGuiView(state));
    expect(html).toContain(expected);
    expect(html).not.toContain(stale);
  });
});

function rendererFixture(draft: string, pollUpdated: boolean): UiNode {
  return {
    tag: "main",
    children: [
      {
        tag: "div",
        attrs: {
          class: "timeline-scroll",
          "data-render-key": "timeline-session-a",
        },
        children: [
          { tag: "p", text: pollUpdated ? "poll updated" : "initial" },
        ],
      },
      {
        tag: "footer",
        attrs: {
          class: "composer-wrap",
          "data-render-key": "composer-project-a",
        },
        children: [
          {
            tag: "form",
            children: [
              {
                tag: "textarea",
                attrs: { id: "task-input", value: draft },
              },
              {
                tag: "button",
                attrs: {
                  "data-role": "send",
                  ...(pollUpdated ? {} : { disabled: "" }),
                },
                text: "发送",
              },
            ],
          },
        ],
      },
    ],
  };
}

class FakeDocument {
  activeElement: FakeElement | null = null;

  createElement(tag: string): FakeElement {
    return new FakeElement(this, tag);
  }
}

class FakeElement {
  readonly ownerDocument: FakeDocument;
  readonly tagName: string;
  readonly children: FakeElement[] = [];
  readonly attributes = new Map<string, string>();
  parentElement: FakeElement | null = null;
  disabled = false;
  checked = false;
  scrollTop = 0;
  selectionStart = 0;
  selectionEnd = 0;
  replaceChildrenCalls = 0;
  private renderedText = "";
  private currentValue = "";

  constructor(ownerDocument: FakeDocument, tag: string) {
    this.ownerDocument = ownerDocument;
    this.tagName = tag.toUpperCase();
  }

  get childNodes(): readonly FakeElement[] {
    return this.children;
  }

  get firstElementChild(): FakeElement | null {
    return this.children[0] ?? null;
  }

  get textContent(): string {
    return this.children.length > 0
      ? this.children.map((child) => child.textContent).join("")
      : this.renderedText;
  }

  set textContent(value: string) {
    for (const child of [...this.children]) child.remove();
    this.renderedText = value;
  }

  get value(): string {
    return this.currentValue;
  }

  set value(value: string) {
    this.currentValue = value;
    this.selectionStart = value.length;
    this.selectionEnd = value.length;
  }

  setAttribute(key: string, value: string): void {
    this.attributes.set(key, value);
  }

  getAttribute(key: string): string | null {
    return this.attributes.get(key) ?? null;
  }

  hasAttribute(key: string): boolean {
    return this.attributes.has(key);
  }

  removeAttribute(key: string): void {
    this.attributes.delete(key);
  }

  append(child: FakeElement): void {
    this.insertBefore(child, null);
  }

  insertBefore(child: FakeElement, reference: FakeElement | null): void {
    child.detach(false);
    const index = reference === null ? -1 : this.children.indexOf(reference);
    if (index < 0) this.children.push(child);
    else this.children.splice(index, 0, child);
    child.parentElement = this;
    this.renderedText = "";
  }

  replaceChildren(...children: FakeElement[]): void {
    this.replaceChildrenCalls += 1;
    for (const child of [...this.children]) child.detach(true);
    this.renderedText = "";
    for (const child of children) this.append(child);
  }

  remove(): void {
    this.detach(true);
  }

  focus(): void {
    this.ownerDocument.activeElement = this;
  }

  private detach(blur: boolean): void {
    if (blur && this.contains(this.ownerDocument.activeElement)) {
      this.ownerDocument.activeElement = null;
    }
    if (this.parentElement) {
      const index = this.parentElement.children.indexOf(this);
      if (index >= 0) this.parentElement.children.splice(index, 1);
      this.parentElement = null;
    }
  }

  private contains(candidate: FakeElement | null): boolean {
    if (candidate === null) return false;
    if (candidate === this) return true;
    return this.children.some((child) => child.contains(candidate));
  }
}

function findByAttribute(
  root: FakeElement,
  key: string,
  value: string,
): FakeElement {
  if (root.getAttribute(key) === value) return root;
  for (const child of root.children) {
    try {
      return findByAttribute(child, key, value);
    } catch {
      // Continue into the next safe in-memory child.
    }
  }
  throw new Error(`Missing test element ${key}=${value}`);
}

function asElement(element: FakeElement): HTMLElement {
  return element as unknown as HTMLElement;
}
