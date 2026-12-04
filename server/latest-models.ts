import fs from 'node:fs';
import path from 'node:path';
import { FAMILIES } from './models';
import { transcriptFile } from './repos';
import { lastHeader } from './runner/exits';
import { readFile } from './runner/log';
import { runDirs } from './runner/session-dirs';
import { digestFile, statsOf } from './transcripts';

/**
 * What each alias runs as when it is left at the latest, by alias: `{ opus: 'claude-opus-5-5' }`.
 *
 * Nothing here knows which version Claude Code calls the latest — that changes with a Claude Code update,
 * and a table of it would be wrong the day after. It is read off the runs instead: a session started on
 * the bare alias (its run header says so; one held to a version names the version beside it) and the
 * model its own transcript then reports. The newest such run per alias wins, so the answer follows
 * Claude Code on its own. An alias no run has used yet has no entry.
 */
export function latestModels(): Record<string, string> {
  const seen = new Map<string, { at: string; id: string }>();
  for (const { dir } of runDirs()) {
    const header = lastHeader(readFile(path.join(dir, 'run.log')));
    const session = readFile(path.join(dir, 'session_id'))?.trim();
    if (!header || !session || !FAMILIES.some((f) => f.id === header.model)) continue;
    if (header.at <= (seen.get(header.model)?.at ?? '')) continue;
    const transcript = transcriptFile(session);
    if (!fs.existsSync(transcript)) continue; // swept, or the run never got as far as writing one
    // The family's own model in that transcript — a session spends a little on a small model beside its own.
    const id = statsOf(digestFile(transcript))
      .byModel.filter((m) => m.model.startsWith(`claude-${header.model}-`))
      .sort((a, b) => b.requests - a.requests)[0]?.model;
    if (id) seen.set(header.model, { at: header.at, id });
  }
  return Object.fromEntries([...seen].map(([alias, { id }]) => [alias, id]));
}
