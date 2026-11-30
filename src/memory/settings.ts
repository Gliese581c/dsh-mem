/** Persisted view-editable settings: reads and writes `settings.json` under the store directory. */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { EditableSettings } from './types.js';

const FILE = 'settings.json';

/** A missing or broken file means "no overrides": config values stay in charge. */
export function loadSettingsOverrides(dir: string): Partial<EditableSettings> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(join(dir, FILE), 'utf8'));
  } catch {
    return {};
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
  const raw = parsed as Record<string, unknown>;
  const overrides: Partial<EditableSettings> = {};
  if (typeof raw.recall === 'boolean') overrides.recall = raw.recall;
  if (raw.captureMode === 'normal' || raw.captureMode === 'chill') overrides.captureMode = raw.captureMode;
  if (typeof raw.observer === 'boolean') overrides.observer = raw.observer;
  if (typeof raw.redact === 'boolean') overrides.redact = raw.redact;
  if (typeof raw.semanticInject === 'boolean') overrides.semanticInject = raw.semanticInject;
  if (typeof raw.recallLimit === 'number' && Number.isFinite(raw.recallLimit)) overrides.recallLimit = raw.recallLimit;
  if (typeof raw.recallRecencyDays === 'number' && Number.isFinite(raw.recallRecencyDays)) {
    overrides.recallRecencyDays = raw.recallRecencyDays;
  }
  if (raw.chromaMode === 'off' || raw.chromaMode === 'http' || raw.chromaMode === 'embedded') {
    overrides.chromaMode = raw.chromaMode;
  }
  if (typeof raw.chromaUrl === 'string') overrides.chromaUrl = raw.chromaUrl;
  if (typeof raw.runtimeMirror === 'string') overrides.runtimeMirror = raw.runtimeMirror;
  return overrides;
}

export function saveSettingsOverrides(dir: string, settings: EditableSettings): void {
  mkdirSync(dir, { recursive: true });
  const target = join(dir, FILE);
  const tmp = `${target}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(settings, null, 2)}\n`);
  // rename is atomic on one filesystem, so a crash leaves the previous file readable.
  renameSync(tmp, target);
}
