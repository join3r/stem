import { useEffect, useRef } from 'react';
import { ArrowUpCircle } from 'lucide-react';
import type { UpdateStatus } from '../shared/types';

// The "there's a newer Stem" dialog. Raised once per launch per version from
// App, for the states worth interrupting for (shared/updates.ts): a build
// sitting downloaded (the AppImage or a mac build in Applications — restart to
// finish) or one sitting on a web page (a deb or a mac build off the dmg, which
// cannot fetch it themselves, and an auto install whose download or swap
// failed). Mirrors the TaskAlertModal markup. "Later" is a real answer: the
// banner under the title bar and the row in Settings → App keep the offer
// open, and a downloaded build installs itself on the next quit.
export function UpdateModal({
  update,
  onInstall,
  onLater
}: {
  update: UpdateStatus;
  onInstall: () => void;
  onLater: () => void;
}) {
  const installRef = useRef<HTMLButtonElement>(null);
  const ready = update.state === 'ready';

  useEffect(() => {
    installRef.current?.focus();
  }, []);

  function onKeyDown(e: React.KeyboardEvent) {
    if (e.key === 'Escape') {
      e.preventDefault();
      onLater();
    } else if (e.key === 'Enter') {
      e.preventDefault();
      onInstall();
    }
  }

  return (
    <div
      className="mcp-approval-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={`Stem ${update.available} is available`}
      onKeyDown={onKeyDown}
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onLater();
      }}
    >
      <div className="mcp-approval-card task-alert-card">
        <div className="mcp-approval-head">
          <span className="row-icon">
            <ArrowUpCircle size={15} />
          </span>
          <strong>{ready ? `Stem ${update.available} is ready to install` : `Stem ${update.available} is out`}</strong>
        </div>
        <p className="task-alert-message">
          {ready
            ? `Restart now, or it installs when you quit.`
            : update.state === 'error'
              ? `You have ${update.appVersion}. The update failed (${update.error}); install the new one from the release page.`
              : `You have ${update.appVersion}. This build can't update itself; install the new one from the release page.`}
        </p>
        <div className="mcp-approval-actions">
          <button className="push" onClick={onLater}>
            Later
          </button>
          <button ref={installRef} className="push default" onClick={onInstall}>
            {ready ? 'Restart now' : 'Get the update'}
          </button>
        </div>
      </div>
    </div>
  );
}
