import { readFile } from "node:fs/promises";

import { describe, expect, it } from "vitest";

import * as replayPresentation from "../src/gui-replay/replay-view.js";
import {
  renderSessionCheckpointReplay,
} from "../src/gui-replay/replay-view.js";
import {
  readSessionCheckpointReplay,
  sealSessionCheckpoint,
  serializeSessionCheckpoint,
  type SessionCheckpointPayload,
} from "../src/persistence/session-checkpoint.js";
import { serializeGuiViewForTest } from "../src/gui-prototype/view.js";

describe("G5 read-only checkpoint replay presentation", () => {
  it("renders validated recovered messages as inert escaped evidence", async () => {
    const payload = await loadPayload(
      "complete-checkpoint-payload-v1.json",
    );
    payload.session.messages[0]!.content =
      '<script>window.pwned = true</script> & "task"';
    const view = renderSessionCheckpointReplay(
      replayResult(payload),
    );
    const html = serializeGuiViewForTest(view);

    expect(html).toContain('data-replay-mode="read-only"');
    expect(html).toContain('data-executes-model="false"');
    expect(html).toContain('data-executes-tools="false"');
    expect(html).toContain('data-mutates-workspace="false"');
    expect(html).toContain("Recovered timeline");
    expect(html).toContain(
      "&lt;script&gt;window.pwned = true&lt;/script&gt; &amp; &quot;task&quot;",
    );
    expect(html).not.toContain("<script>");
    expect(html).not.toContain("<button");
    expect(html).not.toContain("data-action=");
    expect(html).toContain(
      "checkpoint 不包含 workspace diff",
    );
  });

  it("shows partial evidence and keeps crash recovery visibly blocked", async () => {
    const payload = await loadPayload(
      "crash-checkpoint-payload-v1.json",
    );
    const html = serializeGuiViewForTest(
      renderSessionCheckpointReplay(replayResult(payload)),
    );

    expect(html).toContain("部分历史");
    expect(html).toContain("checkpoint 来自非正常关闭");
    expect(html).toContain("工具调用参数与结果未持久化");
    expect(html).toContain("provider 状态未持久化");
    expect(html).toContain('data-recovery-state="blocked"');
    expect(html).toContain("创建新 run");
    expect(html).toContain("不会恢复 provider state");
    expect(html).not.toContain("recovery-run-2");
    expect(html).not.toContain("<button");
  });

  it("renders only decoder issues for corrupt or unknown input", () => {
    const untrusted =
      '{"schemaVersion":2,"apiKey":"sk-test-secret","content":"<img src=x>"}';
    const result = readSessionCheckpointReplay(untrusted);
    expect(result.ok).toBe(false);

    const html = serializeGuiViewForTest(
      renderSessionCheckpointReplay(result),
    );
    expect(html).toContain('data-replay-mode="unavailable"');
    expect(html).toContain("无法打开只读 Replay");
    expect(html).toContain("UNKNOWN_FIELD");
    expect(html).not.toContain("sk-test-secret");
    expect(html).not.toContain("img src");
    expect(html).not.toContain("<button");
  });

  it("renders honest empty states without resolving trajectory evidence", async () => {
    const payload = await loadPayload(
      "complete-checkpoint-payload-v1.json",
    );
    payload.session.messages = [];
    payload.session.runReferences = [];
    const html = serializeGuiViewForTest(
      renderSessionCheckpointReplay(replayResult(payload)),
    );

    expect(html).toContain("checkpoint 没有可显示的消息");
    expect(html).toContain("没有可用 run reference");
    expect(html).toContain("没有 crash recovery candidate");
    expect(Object.keys(replayPresentation)).not.toContain("resume");
    expect(Object.keys(replayPresentation)).not.toContain(
      "resolveTrajectory",
    );
    expect(Object.keys(replayPresentation)).not.toContain("execute");
  });
});

function replayResult(payload: SessionCheckpointPayload) {
  return readSessionCheckpointReplay(
    serializeSessionCheckpoint(sealSessionCheckpoint(payload)),
  );
}

async function loadPayload(
  name: string,
): Promise<SessionCheckpointPayload> {
  const raw = await readFile(
    new URL(`./fixtures/persistence/${name}`, import.meta.url),
    "utf8",
  );
  return JSON.parse(raw) as SessionCheckpointPayload;
}
