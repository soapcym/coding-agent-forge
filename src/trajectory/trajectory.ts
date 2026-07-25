import { appendFile, mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

import type { TrajectoryStep } from "../core/types.js";

export interface TrajectorySink {
  append(step: TrajectoryStep): Promise<void>;
}

export class InMemoryTrajectorySink implements TrajectorySink {
  readonly steps: TrajectoryStep[] = [];

  async append(step: TrajectoryStep): Promise<void> {
    this.steps.push(structuredClone(step));
  }
}

export class JsonlTrajectorySink implements TrajectorySink {
  constructor(private readonly filePath: string) {}

  async reset(): Promise<void> {
    await mkdir(dirname(this.filePath), { recursive: true });
    await writeFile(this.filePath, "", "utf8");
  }

  async append(step: TrajectoryStep): Promise<void> {
    await mkdir(dirname(this.filePath), { recursive: true });
    await appendFile(this.filePath, `${JSON.stringify(step)}\n`, "utf8");
  }
}
