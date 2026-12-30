import { readFileSync } from "node:fs";
import { z } from "zod";

const optionalText = z.string().nullish();
const identity = { sync_id: optionalText, session_id: z.string() };
const snapshot = z.object({
  version: z.literal("0.2.0"),
  exported_at: z.string(),
  sessions: z
    .array(z.object({ id: z.string(), project: z.string() }))
    .nullable(),
  prompts: z.array(z.object(identity)).nullable(),
  observations: z.array(
    z.object({
      ...identity,
      id: z.number().int(),
      title: z.string(),
      content: z.string(),
      project: optionalText,
      scope: z.string(),
      type: z.string(),
      topic_key: optionalText,
      org: optionalText,
      pinned: z.boolean().optional(),
      deleted_at: optionalText,
      superseded_by_sync_id: optionalText,
      revision_count: z.number().optional(),
    }),
  ),
  relations: z
    .array(z.object({ source_id: z.string(), target_id: z.string() }))
    .nullish(),
  prompt_tombstones: z.array(z.object({ sync_id: z.string() })).nullish(),
});

export function audit(path: string) {
  // Never surface JSON parser snippets or field values from private archives.
  let json: unknown;
  try {
    json = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new Error("Cannot read Engram JSON export");
  }
  const parsed = snapshot.safeParse(json);
  if (!parsed.success)
    throw new Error("Expected an Engram direct JSON export, format 0.2.0");
  const {
    version,
    sessions,
    observations,
    prompts,
    relations,
    prompt_tombstones,
  } = parsed.data;
  const bySession = new Map(sessions?.map((s) => [s.id, s.project]));
  const ids = new Set<string>();
  const topics = new Set<string>();
  const flags = {
    summaryRows: 0,
    pinned: 0,
    nonProjectScope: 0,
    deleted: 0,
    superseded: 0,
    revised: 0,
    missingSession: 0,
    missingProject: 0,
    projectMismatch: 0,
    missingSyncId: 0,
    duplicateSyncId: 0,
    activeTopicCollisions: 0,
  };
  for (const row of observations) {
    const fromSession = bySession.get(row.session_id);
    const project = row.project || fromSession;
    if (row.type === "session_summary") flags.summaryRows++;
    if (row.pinned) flags.pinned++;
    if (row.scope !== "project") flags.nonProjectScope++;
    if (row.deleted_at) flags.deleted++;
    if (row.superseded_by_sync_id) flags.superseded++;
    if ((row.revision_count ?? 0) > 1) flags.revised++;
    if (fromSession === undefined) flags.missingSession++;
    if (!project) flags.missingProject++;
    if (row.project && fromSession && row.project !== fromSession)
      flags.projectMismatch++;
    if (!row.sync_id) flags.missingSyncId++;
    else if (ids.has(row.sync_id)) flags.duplicateSyncId++;
    else ids.add(row.sync_id);
    if (row.topic_key && !row.deleted_at && !row.superseded_by_sync_id) {
      const key = JSON.stringify([
        project,
        row.scope,
        row.org ?? "",
        row.topic_key,
      ]);
      if (topics.has(key)) flags.activeTopicCollisions++;
      else topics.add(key);
    }
  }
  const tombstones = new Set(prompt_tombstones?.map((t) => t.sync_id));
  return {
    version,
    sessions: sessions?.length ?? 0,
    observations: observations.length,
    observationFlags: flags,
    prompts: prompts?.length ?? 0,
    promptTombstones: prompt_tombstones?.length ?? 0,
    tombstonedPromptsPresent:
      prompts?.filter((p) => p.sync_id && tombstones.has(p.sync_id)).length ??
      0,
    relations: relations?.length ?? 0,
    unresolvedRelations:
      relations?.filter((r) => !ids.has(r.source_id) || !ids.has(r.target_id))
        .length ?? 0,
    unresolvedSuccessors: observations.filter(
      (o) => o.superseded_by_sync_id && !ids.has(o.superseded_by_sync_id),
    ).length,
  };
}
