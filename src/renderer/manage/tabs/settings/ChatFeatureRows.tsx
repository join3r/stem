import { useEffect, useState } from 'react';
import type { ChatFeatureSettings, DeviceInfo } from '../../../../shared/types';
import { InfoTip } from '../../../ui/InfoTip';
import { RowSelect, ValueRow } from './rows';

/**
 * Settings → Features → Coding agents / Computer control, the server-wide half:
 * whether a chat that runs as NO persona gets the tool, and where it runs.
 * Personas are untouched — their pins stay the whole story for them, which is
 * what the hints say, because "why can't my Secretary do this?" is the question
 * this switch invites. Beside the per-machine consent rows, which is why every
 * label here says "chats" and the consent rows say "this computer".
 *
 * "Let the model choose" is `target: null`. A fixed target is what a small
 * local model copes with; a strong model can pick per request.
 */

const CHOOSE = '';

// An older server answers settings without `chatFeatures`: read it as off
// rather than throwing (the renderer has no error boundary), and let a save
// fail on its own.
const OFF = { allow: false, target: null };

/** The machine a fixed pick should start on: this computer when it qualifies, else the model's choice. */
function thisComputer(devices: DeviceInfo[], deviceId: string | null, qualifies: (d: DeviceInfo) => boolean) {
  return deviceId ? devices.find((d) => d.id === deviceId && qualifies(d)) : undefined;
}

export function ChatCodingRows({
  devices,
  remote,
  clientDeviceId
}: {
  devices: DeviceInfo[];
  remote: boolean;
  clientDeviceId: string | null;
}) {
  const [coding, setCoding] = useState<ChatFeatureSettings['coding'] | null>(null);
  const [agents, setAgents] = useState<string[]>([]);

  useEffect(() => {
    void window.stem.getSettings().then((s) => setCoding(s.chatFeatures?.coding ?? OFF));
    window.stem.listCodingAgents().then(setAgents).catch(() => setAgents([]));
  }, []);

  function save(next: ChatFeatureSettings['coding']) {
    setCoding(next); // optimistic; reconcile below
    window.stem
      .updateChatFeatureSettings({ coding: next })
      .then((s) => setCoding(s.chatFeatures?.coding ?? OFF))
      .catch(() => void window.stem.getSettings().then((s) => setCoding(s.chatFeatures?.coding ?? OFF)));
  }

  if (!coding) return null;
  const hosts = devices.filter((d) => d.runsCodingAgents);
  const defaultAgent = agents.includes('claude') ? 'claude' : (agents[0] ?? 'claude');
  const serverLabel = remote ? 'Stem’s server' : 'This computer';

  function allow(on: boolean) {
    if (!on || coding!.target) return save({ ...coding!, allow: on });
    // First switch-on: start somewhere that works right away — this computer
    // (the server itself on a local install) — else leave the pick to the model.
    const here = thisComputer(devices, clientDeviceId, (d) => !!d.runsCodingAgents);
    const target = here
      ? { agent: defaultAgent, device: here.id }
      : !remote
        ? { agent: defaultAgent }
        : null;
    save({ allow: true, target });
  }

  // The computer select carries the mode: blank = the model chooses.
  const computerValue = coding.target ? (coding.target.device ?? 'server') : CHOOSE;
  const computerOptions = [
    { value: CHOOSE, label: 'Let the model choose' },
    { value: 'server', label: serverLabel },
    ...hosts.map((d) => ({ value: d.id, label: d.label })),
    // A pick whose computer has since switched coding agents off (or was
    // unpaired) stays visible as what is stored, not silently blank.
    ...(coding.target?.device && !hosts.some((d) => d.id === coding.target?.device)
      ? [
          {
            value: coding.target.device,
            label: `${devices.find((d) => d.id === coding.target?.device)?.label ?? coding.target.device} (not running coding agents)`
          }
        ]
      : [])
  ];
  const agentOptions = [
    ...agents.map((a) => ({ value: a, label: a })),
    ...(coding.target && !agents.includes(coding.target.agent)
      ? [{ value: coding.target.agent, label: coding.target.agent }]
      : [])
  ];

  return (
    <>
      <ValueRow
        label={<strong>Allow in chats</strong>}
        hint={
          <>
            Chats with no persona, on every device{' '}
            <InfoTip label="About coding agents in chats">
              Lets a chat with no persona hand work to a coding agent when you ask. Personas use their own
              setup. The agent’s computer also needs “Run coding agents on this computer” on.
            </InfoTip>
          </>
        }
      >
        <button
          className={`switch${coding.allow ? ' on' : ''}`}
          role="switch"
          aria-checked={coding.allow}
          aria-label="Allow coding agents in chats"
          onClick={() => allow(!coding.allow)}
        />
      </ValueRow>
      {coding.allow && (
        <ValueRow
          label="In chats, run on"
          hint={
            coding.target
              ? 'Every chat’s coding agent runs here'
              : 'The model picks an agent and computer each time, from those turned on'
          }
        >
          <RowSelect
            ariaLabel="Where chats run coding agents"
            value={computerValue}
            options={computerOptions}
            onChange={(v) =>
              save({
                ...coding,
                target:
                  v === CHOOSE
                    ? null
                    : { agent: coding.target?.agent ?? defaultAgent, ...(v === 'server' ? {} : { device: v }) }
              })
            }
          />
        </ValueRow>
      )}
      {coding.allow && coding.target && (
        <ValueRow label="With agent" hint="Needs to be installed on that computer">
          <RowSelect
            ariaLabel="Coding agent for chats"
            value={coding.target.agent}
            options={agentOptions}
            onChange={(agent) => save({ ...coding, target: { ...coding.target!, agent } })}
          />
        </ValueRow>
      )}
    </>
  );
}

/** What differs between the two "drive a Mac" features' chat rows. */
const MAC_FEATURES = {
  computer: {
    qualifies: (d: DeviceInfo) => !!d.runsComputer,
    notLetting: 'not letting Stem control it',
    allowLabel: 'Allow computer control in chats',
    tipLabel: 'About computer control in chats',
    tip: (
      <>
        Lets a chat with no persona see and control a computer when you ask. Personas need their own pin.
        The computer also needs “Let Stem control this computer” on and shows a banner while in use. The
        chat’s model must accept images.
      </>
    ),
    targetLabel: 'In chats, control',
    targetAria: 'Computer chats control',
    pickHint: 'The model picks the computer each time',
    fixedHint: 'Every chat drives this computer'
  },
  browser: {
    qualifies: (d: DeviceInfo) => !!d.runsBrowser,
    notLetting: 'not letting Stem drive its browser',
    allowLabel: 'Allow browser control in chats',
    tipLabel: 'About browser control in chats',
    tip: (
      <>
        Lets a chat with no persona work in your real, signed-in browser when you ask. Personas need their own
        pin. The computer also needs its browser-control switch on; Stem’s tab shows a Stop button.
      </>
    ),
    targetLabel: 'Browser for chats',
    targetAria: 'Computer whose browser chats use',
    pickHint: 'The model picks the computer each time',
    fixedHint: 'Every chat uses this computer’s browser'
  }
} as const;

function ChatMacRows({
  feature,
  devices,
  clientDeviceId
}: {
  feature: keyof typeof MAC_FEATURES;
  devices: DeviceInfo[];
  clientDeviceId: string | null;
}) {
  const f = MAC_FEATURES[feature];
  // The browser's target also carries `profiles`; the shared rows treat both as computer's shape.
  const [value, setValue] = useState<NonNullable<ChatFeatureSettings['browser']> | null>(null);

  useEffect(() => {
    void window.stem.getSettings().then((s) => setValue(s.chatFeatures?.[feature] ?? OFF));
  }, [feature]);

  function save(next: NonNullable<ChatFeatureSettings['browser']>) {
    setValue(next); // optimistic; reconcile below
    window.stem
      .updateChatFeatureSettings({ [feature]: next })
      .then((s) => setValue(s.chatFeatures?.[feature] ?? OFF))
      .catch(() => void window.stem.getSettings().then((s) => setValue(s.chatFeatures?.[feature] ?? OFF)));
  }

  if (!value) return null;
  const macs = devices.filter(f.qualifies);

  function allow(on: boolean) {
    if (!on || value!.target) return save({ ...value!, allow: on });
    const here = thisComputer(devices, clientDeviceId, f.qualifies);
    save({ allow: true, target: here ? { device: here.id } : null });
  }

  const options = [
    { value: CHOOSE, label: 'Let the model choose' },
    ...macs.map((d) => ({ value: d.id, label: d.label })),
    ...(value.target && !macs.some((d) => d.id === value.target?.device)
      ? [
          {
            value: value.target.device,
            label: `${devices.find((d) => d.id === value.target?.device)?.label ?? value.target.device} (${f.notLetting})`
          }
        ]
      : [])
  ];

  return (
    <>
      <ValueRow
        label={<strong>Allow in chats</strong>}
        hint={
          <>
            Chats with no persona, on every device{' '}
            <InfoTip label={f.tipLabel}>{f.tip}</InfoTip>
          </>
        }
      >
        <button
          className={`switch${value.allow ? ' on' : ''}`}
          role="switch"
          aria-checked={value.allow}
          aria-label={f.allowLabel}
          onClick={() => allow(!value.allow)}
        />
      </ValueRow>
      {value.allow && (
        <ValueRow
          label={f.targetLabel}
          hint={value.target ? f.fixedHint : f.pickHint}
        >
          <RowSelect
            ariaLabel={f.targetAria}
            value={value.target?.device ?? CHOOSE}
            options={options}
            onChange={(v) => save({ ...value, target: v === CHOOSE ? null : { device: v } })}
          />
        </ValueRow>
      )}
      {feature === 'browser' && value.allow && value.target && (
        <ChatBrowserProfiles
          profiles={devices.find((d) => d.id === value.target?.device)?.browserProfiles ?? []}
          target={value.target as NonNullable<NonNullable<ChatFeatureSettings['browser']>['target']>}
          onChange={(target) => save({ ...value, target })}
        />
      )}
    </>
  );
}

/** Settings' chats row: which profiles of the fixed Mac's browser chats may use, once it has several. */
function ChatBrowserProfiles({
  profiles,
  target,
  onChange
}: {
  profiles: { id: string; name: string }[];
  target: NonNullable<NonNullable<ChatFeatureSettings['browser']>['target']>;
  onChange: (target: NonNullable<NonNullable<ChatFeatureSettings['browser']>['target']>) => void;
}) {
  if (profiles.length < 2 && !target.profiles) return null;
  return (
    <div className="set-vbody">
      <BrowserProfileChecks
        profiles={profiles}
        value={target.profiles}
        onChange={(profilesNext) =>
          onChange({ device: target.device, ...(profilesNext ? { profiles: profilesNext } : {}) })
        }
      />
    </div>
  );
}

/** Why computer control wears an Alpha pill, in Settings and the persona editor. */
export const COMPUTER_ALPHA_TITLE = 'Alpha: it works, but can misclick or lose its place, and its rules may change.';

export function ChatComputerRows(props: { devices: DeviceInfo[]; clientDeviceId: string | null }) {
  return <ChatMacRows feature="computer" {...props} />;
}

export function ChatBrowserRows(props: { devices: DeviceInfo[]; clientDeviceId: string | null }) {
  return <ChatMacRows feature="browser" {...props} />;
}

/**
 * Which browser profiles on a Mac a persona or chats may use: every one
 * (absent — profiles set up later included) or the ones ticked, which may be
 * none. Shared by the persona editor's browser pin and Settings' chat rows.
 * The Mac enforces it.
 */
export function BrowserProfileChecks({
  profiles,
  value,
  onChange
}: {
  profiles: { id: string; name: string }[];
  value: string[] | undefined;
  onChange: (next: string[] | undefined) => void;
}) {
  const all = value === undefined;
  const ticked = (id: string) => all || value.includes(id);
  const count = all ? profiles.length : value.filter((id) => profiles.some((p) => p.id === id)).length;
  const stale = all ? [] : value.filter((id) => !profiles.some((p) => p.id === id));
  return (
    <div className="browser-profile-checks">
      <label className="persona-cap">
        <input
          type="checkbox"
          checked={all}
          onChange={(e) => onChange(e.target.checked ? undefined : profiles.map((p) => p.id))}
        />
        <span>Every profile, including ones set up later</span>
      </label>
      {profiles.map((p) => (
        <label key={p.id} className="persona-cap browser-profile-check">
          <input
            type="checkbox"
            checked={ticked(p.id)}
            onChange={(e) => {
              const current = all ? profiles.map((x) => x.id) : value;
              const rest = current.filter((id) => id !== p.id);
              const next = e.target.checked ? [...rest, p.id] : rest;
              onChange(profiles.every((x) => next.includes(x.id)) && stale.length === 0 ? undefined : next);
            }}
          />
          <span>{p.name}</span>
        </label>
      ))}
      {stale.map((id) => (
        <label key={id} className="persona-cap browser-profile-check persona-mcp-stale">
          <input type="checkbox" checked onChange={() => onChange(value!.filter((x) => x !== id))} />
          <span>A profile no longer set up on this Mac</span>
        </label>
      ))}
      {count === 0 && stale.length === 0 && <em className="scratch-empty">No profile ticked: the browser stays off here.</em>}
    </div>
  );
}
