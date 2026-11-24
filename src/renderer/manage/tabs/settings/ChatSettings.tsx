import { useEffect, useRef, useState } from 'react';
import type { ChatsSettings, CustomInstructionsSettings, ModelSummary, WebSearchSettings } from '../../../../shared/types';
import { InfoTip } from '../../../ui/InfoTip';
import { broadcastWebSearch, useWebSearchSync } from '../../../webSearch';
import { DisclosureRow, RowSelect, ValueRow } from './rows';
import { QuickChatSection } from './QuickChatSettings';

/**
 * Settings → App, top half: everywhere you talk to Stem — the main
 * conversation and the Quick Chat overlay. How chats get named, and the
 * instructions carried into every turn. Which model answers lives under
 * Models, beside the other roles that follow it. What the assistant may
 * DO while it works (commands, coding agents, computer control) lives under
 * Features: that policy governs every conversation at once.
 *
 * Layout is the settings-row idiom (rows.tsx): the tab reads as an answer
 * sheet, and the instruction textareas live one level down behind their row.
 */
export function ConversationSections({ models }: { models: ModelSummary[] }) {
  const [ws, setWs] = useState<WebSearchSettings>({
    main: true,
    quickChat: true,
    provider: 'auto',
    credentials: {}
  });
  const [ci, setCi] = useState<CustomInstructionsSettings>({ main: '', quickChat: '' });
  const [chats, setChats] = useState<ChatsSettings | null>(null);
  // Per-field debounce so typing doesn't spam the atomic settings writer.
  const ciMainTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    void window.stem.getSettings().then((s) => {
      setWs(s.webSearch);
      setCi(s.customInstructions);
      setChats(s.chats);
    });
  }, []);

  // The composer's Web button is the same switch, one component away in this same
  // window: tell it after the write, and follow it when it is the one clicked.
  useWebSearchSync((flags) => setWs((cur) => ({ ...cur, ...flags })));

  function updateWebSearch(patch: Partial<WebSearchSettings>) {
    setWs((cur) => ({ ...cur, ...patch })); // optimistic; reconcile below
    window.stem.updateWebSearch(patch).then((s) => {
      setWs(s.webSearch);
      broadcastWebSearch(s.webSearch);
    });
  }

  function updateChats(patch: Partial<ChatsSettings>) {
    setChats((cur) => (cur ? { ...cur, ...patch } : cur)); // optimistic; reconcile below
    window.stem.updateChatsSettings(patch).then((s) => {
      setChats(s.chats);
      // The chat list lives in this same window and re-reads the settings for
      // itself. Told after the write, not before, or it would read the old value.
      window.dispatchEvent(new CustomEvent('stem:chat-settings'));
    });
  }

  function saveCiMain(value: string) {
    setCi((c) => ({ ...c, main: value }));
    if (ciMainTimer.current) clearTimeout(ciMainTimer.current);
    ciMainTimer.current = setTimeout(() => void window.stem.updateCustomInstructions({ main: value }), 400);
  }

  return (
    <div>
      <div className="grp-head">Conversation</div>
      <div className="group">
        <ValueRow label="Web search" hint="Live results with citations">
          <input
            type="checkbox"
            className="vcheck"
            aria-label="Web search"
            checked={ws.main}
            onChange={(e) => updateWebSearch({ main: e.target.checked })}
          />
        </ValueRow>
        <ValueRow
          label={
            <>
              Subjects{' '}
              <InfoTip label="About chat subjects">
                Stem gives each chat a short subject and updates it as the chat grows. <strong>Everywhere</strong>: the subject becomes the chat’s
                name. <strong>Inbox only</strong>: shown in the Inbox; names stay. <strong>Off</strong>:
                no model call; chats are named after your first line. Names you type are never
                replaced. The model is set in Models.
              </InfoTip>
            </>
          }
        >
          <RowSelect
            ariaLabel="Subjects"
            value={chats?.subjects ?? 'everywhere'}
            options={[
              { value: 'off', label: 'Off', title: 'Never write subjects' },
              { value: 'inbox', label: 'Inbox only', title: "Write subjects, but don't rename chats" },
              { value: 'everywhere', label: 'Everywhere', title: "Use the subject as the chat's name" }
            ]}
            onChange={(v) => updateChats({ subjects: v as ChatsSettings['subjects'] })}
          />
        </ValueRow>
        <ValueRow
          label={
            <>
              Preview lines in the Inbox{' '}
              <InfoTip label="About preview lines">
                How much of the newest message shows under each Inbox subject.
              </InfoTip>
            </>
          }
        >
          <RowSelect
            ariaLabel="Preview lines in the Inbox"
            value={String(chats?.previewLines ?? 1)}
            options={[
              { value: '0', label: 'None' },
              { value: '1', label: '1 line' },
              { value: '2', label: '2 lines' }
            ]}
            onChange={(v) => updateChats({ previewLines: Number(v) as ChatsSettings['previewLines'] })}
          />
        </ValueRow>
        <DisclosureRow
          label={
            <>
              Standing instructions{' '}
              <InfoTip label="About standing instructions">
                Rules Stem follows in every reply, in the main app and Quick Chat. Stem can update them
                when you ask.
              </InfoTip>
            </>
          }
          value={ci.main.trim() ? ci.main.trim() : 'not set'}
        >
          <textarea
            className="ci-textarea"
            value={ci.main}
            onChange={(e) => saveCiMain(e.target.value)}
            rows={5}
            placeholder="e.g. Reply briefly. Use plain Markdown."
          />
        </DisclosureRow>
      </div>

      <QuickChatSection models={models} />
    </div>
  );
}
