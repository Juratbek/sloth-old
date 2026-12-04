import { useEffect, useState, type ReactNode } from 'react';
import type { SlothConfig } from '../../server/config-types';
import type { ModelChoice } from '../../server/types';
import { useModels } from '../hooks/use-models';
import { modelName } from '../lib/format';
import { TextInput, inputStyle } from '../setup/ui';

/**
 * What every settings section gets: the config being edited, a way to change part of it, and the saving
 * itself — the shell keeps the one Save for the whole draft, and a section that would rather show its own
 * button (`ownSave`) presses the same one rather than writing a second way to save.
 */
export interface SectionProps {
  draft: SlothConfig;
  patch: (p: Partial<SlothConfig>) => void;
  /** The config as it is saved: what a section compares the draft against to know it is dirty. */
  baseline: SlothConfig;
  save: () => void;
  discard: () => void;
  saving: boolean;
  saveError?: string;
}

/** One setting: its name and what it does on the left, the control on the right. */
export function Row({ label, hint, children, wide }: { label: string; hint?: ReactNode; children: ReactNode; wide?: boolean }) {
  return (
    <div className="flex items-start gap-6 py-4">
      <div className="min-w-0 flex-1">
        <p className="text-sm text-fg-strong">{label}</p>
        {hint && <p className="mt-0.5 text-xs leading-relaxed text-fg-muted">{hint}</p>}
      </div>
      <div className={`flex shrink-0 justify-end ${wide ? 'w-80' : 'w-56'}`}>{children}</div>
    </div>
  );
}

export function Toggle({ checked, onChange, label, disabled }: { checked: boolean; onChange: (v: boolean) => void; label: string; disabled?: boolean }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={`relative mt-0.5 inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors disabled:opacity-40 ${checked ? 'bg-accent' : 'bg-edge-strong'}`}
    >
      <span className={`h-4 w-4 rounded-full bg-white shadow transition-transform ${checked ? 'translate-x-[18px]' : 'translate-x-[2px]'}`} />
    </button>
  );
}

/** A select with exactly the given options — plus a placeholder while nothing is chosen. */
export function Choose({
  value,
  onChange,
  options,
  placeholder = 'choose…',
  label,
}: {
  value: string;
  onChange: (v: string) => void;
  options: { id: string; name: string }[];
  placeholder?: string;
  label?: string;
}) {
  return (
    <select aria-label={label} value={value} onChange={(e) => onChange(e.target.value)} className={inputStyle}>
      {!options.some((o) => o.id === value) && <option value={value}>{placeholder}</option>}
      {options.map((o) => (
        <option key={o.id} value={o.id}>
          {o.name}
        </option>
      ))}
    </select>
  );
}

/**
 * A list edited as one line of text — logins separated by commas, a command's words by spaces. The text
 * is kept as typed (a trailing comma survives) and only re-rendered from the value when that changes
 * underneath it: a discard, a restore, a save.
 */
export function ListInput({
  value,
  onChange,
  split,
  join,
  placeholder,
}: {
  value: string[];
  onChange: (v: string[]) => void;
  split: RegExp;
  join: string;
  placeholder?: string;
}) {
  const parse = (t: string) => t.split(split).filter(Boolean);
  const [text, setText] = useState(value.join(join));
  useEffect(() => {
    setText((t) => (parse(t).join('\0') === value.join('\0') ? t : value.join(join)));
  }, [value]); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <TextInput
      value={text}
      onChange={(t) => {
        setText(t);
        onChange(parse(t));
      }}
      placeholder={placeholder}
    />
  );
}

/** A model id as the family names it — "Opus 5.5" — or as close as its id reads for one the table has not met. */
const versionName = (c: ModelChoice, id: string) => c.versions?.find((v) => v.id === id)?.name ?? modelName(id) ?? id;

/**
 * An alias as it will actually run: the version it is held to, else the one it was last seen to run as
 * while left at the latest. "Opus" alone never said which Opus.
 */
export function runsAs(c: ModelChoice, pinned?: string): string {
  if (!c.versions?.length) return c.name;
  if (pinned) return versionName(c, pinned);
  return c.latest ? `${versionName(c, c.latest)} (latest)` : `${c.name} (latest)`;
}

/** The version one family is held to, for every agent set to it — empty is "whatever Claude Code calls the latest". */
export function VersionPicker({ family, value, onChange }: { family: ModelChoice; value: string; onChange: (v: string) => void }) {
  const versions = family.versions ?? [];
  return (
    <select aria-label={`${family.name} version`} value={value} onChange={(e) => onChange(e.target.value)} className={inputStyle}>
      <option value="">{family.latest ? `Latest — now ${versionName(family, family.latest)}` : 'Latest'}</option>
      {/* A saved id the table does not list stays selectable, so opening the page cannot rewrite it. */}
      {value && !versions.some((v) => v.id === value) && <option value={value}>{value}</option>}
      {versions.map((v) => (
        <option key={v.id} value={v.id}>
          {v.name}
        </option>
      ))}
    </select>
  );
}

/**
 * One agent's model, grouped by the provider that serves it. An alias is shown as the version it runs as
 * (`versions` is what the families are held to). A provider whose key this machine does not
 * have is still listed — greyed out and naming the variable that would turn it on — so a model can be
 * seen before it can be picked. Anything not on the list is typed in as a custom id, which still routes:
 * `server/models.ts` recognises a versioned id by its family.
 */
export function ModelPicker({ value, onChange, label, versions }: { value: string; onChange: (v: string) => void; label: string; versions: Record<string, string> }) {
  const choices = useModels();
  const listed = choices.some((c) => c.id === value);
  const [custom, setCustom] = useState(!listed);
  // A restore or a discard that lands on a listed model closes the custom field — adjusted while
  // rendering, so no effect is needed for what is not a subscription to anything outside React.
  const [prev, setPrev] = useState(value);
  if (value !== prev) {
    setPrev(value);
    if (listed && custom) setCustom(false);
  }
  const providers = [...new Map(choices.map((c) => [c.provider, c.providerLabel])).entries()];
  return (
    <div className="w-full space-y-1.5">
      <select
        aria-label={label}
        value={custom ? 'custom' : value}
        onChange={(e) => {
          if (e.target.value === 'custom') setCustom(true);
          else {
            setCustom(false);
            onChange(e.target.value);
          }
        }}
        className={inputStyle}
      >
        {providers.map(([id, providerLabel]) => (
          <optgroup key={id} label={providerLabel}>
            {choices
              .filter((c) => c.provider === id)
              // The configured model stays selectable even where its key has gone missing, so opening
              // the page cannot silently rewrite a saved choice.
              .map((c) => (
                <option key={c.id} value={c.id} disabled={!c.available && c.id !== value}>
                  {runsAs(c, versions[c.id])}
                  {c.hint ? ` — ${c.hint}` : ''}
                  {c.available ? '' : ` — set ${c.tokenEnv}`}
                </option>
              ))}
          </optgroup>
        ))}
        <option value="custom">Custom model id…</option>
      </select>
      {custom && <TextInput value={value} onChange={onChange} placeholder="claude-opus-5" />}
    </div>
  );
}
