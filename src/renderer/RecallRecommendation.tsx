import { useState } from 'react';
import { Check, TriangleAlert } from 'lucide-react';
import type { PartialRetrievalSettings, RetrievalSettings } from '../shared/types';
import { recallSetupStatus, recommendedRetrievalPatch } from '../shared/recall-recommended';

// The one-time offer inside the "what's new" popup for a release that changed
// the recall defaults. Fresh installs already get the recommended models; an
// existing install keeps whatever it had stored, which is exactly the person
// this is for. Two buttons, because a recommendation with only an accept button
// reads as a demand: Switch applies the same settings write the Memory tab makes
// (models download in the background; facts re-index only if the embedder
// changed), Keep leaves everything as it is and says so. Either way the popup's
// seen-marker means nobody is asked twice.

/** Human name for the stages a setup is running, for the "you have X" line. */
function describe(retrieval: RetrievalSettings): string {
  const { embedOk, rerankOk } = recallSetupStatus(retrieval);
  const parts: string[] = [];
  if (!embedOk) {
    const e = retrieval.embeddings;
    parts.push(e.mode === 'off' ? 'keyword-only ranking' : `the ${e.localModel} embedder`);
  }
  if (!rerankOk) {
    const r = retrieval.reranker;
    parts.push(r.mode === 'off' ? 'no reranker' : `the ${r.localModel} reranker`);
  }
  return parts.join(' and ');
}

export function RecallRecommendation({
  retrieval,
  onApply
}: {
  retrieval: RetrievalSettings;
  /** Persist the patch; resolves when the server has it. */
  onApply: (patch: PartialRetrievalSettings) => Promise<unknown>;
}) {
  const [state, setState] = useState<'offer' | 'applying' | 'done' | 'kept' | 'error'>('offer');
  const [error, setError] = useState<string | null>(null);
  const patch = recommendedRetrievalPatch(retrieval);
  if (!patch) return null;
  // One download per stage the patch moves: the embedder (and a re-index) and GTE.
  const embedChanges = Boolean(patch.embeddings);
  const downloads = (embedChanges ? 1 : 0) + (patch.reranker ? 1 : 0);

  async function apply() {
    if (!patch) return;
    setState('applying');
    try {
      await onApply(patch);
      setState('done');
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setState('error');
    }
  }

  if (state === 'done') {
    return (
      <div className="callout callout-info release-notes-recommend" role="note" aria-label="Recommended memory setup">
        <p>
          <Check size={13} /> <strong>Switched.</strong> The {downloads > 1 ? 'models download' : 'model downloads'} in
          the background{embedChanges ? ' and memory re-indexes as it is used' : ''}.
        </p>
      </div>
    );
  }
  if (state === 'kept') {
    return (
      <div className="callout callout-info release-notes-recommend" role="note" aria-label="Recommended memory setup">
        <p>
          <Check size={13} /> <strong>Kept.</strong> Switch later under Manage → Memory.
        </p>
      </div>
    );
  }
  return (
    <div className="callout callout-info release-notes-recommend" role="note" aria-label="Recommended memory setup">
      <p>
        <strong>Memory search has a new recommended setup.</strong> It finds about 70% of relevant memories (Qwen3: under 40%) with half the RAM.
        You still use {describe(retrieval)}.
        {embedChanges && ' Switching re-indexes your memory once, in the background.'}
      </p>
      {state === 'error' && (
        <p className="retrieval-status-error">
          <TriangleAlert size={12} /> Could not switch: {error}. Try under Manage → Memory.
        </p>
      )}
      <div className="push-row">
        <button className="push default" onClick={apply} disabled={state === 'applying'}>
          {state === 'applying' ? 'Switching…' : 'Switch to the recommended setup'}
        </button>
        <button className="push" onClick={() => setState('kept')} disabled={state === 'applying'}>
          Keep my current setup
        </button>
      </div>
    </div>
  );
}
