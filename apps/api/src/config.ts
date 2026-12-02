import { readFileSync } from "node:fs";
import type { ProjectDirectory } from "./handlers.js";
import { RulesFileSchema } from "./schemas.js";
import type { ProjectConfig } from "./types.js";

/** Phase 1: static rules loaded from a file at boot. Phase 3b replaces this with versioned snapshots. */
export class StaticProjectDirectory implements ProjectDirectory {
  private readonly byId: ReadonlyMap<string, ProjectConfig>;

  constructor(projects: readonly ProjectConfig[]) {
    this.byId = new Map(projects.map((p) => [p.id, p]));
  }

  static fromFile(path: string): StaticProjectDirectory {
    const parsed = RulesFileSchema.parse(JSON.parse(readFileSync(path, "utf8")));
    return new StaticProjectDirectory(parsed.projects as ProjectConfig[]);
  }

  get(projectId: string): ProjectConfig | undefined {
    return this.byId.get(projectId);
  }

  get size(): number {
    return this.byId.size;
  }
}
