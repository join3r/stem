// Voice chat (chat/voice.tsx): clicking the composer's voice button turns the
// composer into a voice panel (who is talking, what Stem heard, Mute, End),
// and the passage being read aloud is highlighted in the reply. WebRTC and the
// microphone are stubbed in the page, so no real call is placed: the stub's
// data channel stands in for OpenAI's events, and ask_stem runs a real
// (FakeBackend) turn in the open chat.
import { test as base, expect } from '@playwright/test';
import type { ElectronApplication, Page } from '@playwright/test';
import { closeApp, launchApp, mainWindowOf, type LaunchedApp } from './electron';

const test = base.extend<{ launched: LaunchedApp; win: Page }>({
  launched: async ({}, use) => {
    const launched = await launchApp({ env: { STEM_E2E_PROVIDERS: 'openai-codex' } });
    await use(launched);
    await closeApp(launched);
  },
  win: async ({ launched }, use) => {
    await use(await mainWindowOf(launched.app as ElectronApplication));
  }
});

/** Replace WebRTC + getUserMedia with stubs; the call then waits for the test to open its channel. */
async function stubWebRtc(win: Page): Promise<void> {
  await win.evaluate(() => {
    const w = window as unknown as Record<string, unknown>;
    navigator.mediaDevices.getUserMedia = async () => new AudioContext().createMediaStreamDestination().stream;
    class FakePeer {
      localDescription = { sdp: '' };
      connectionState = 'new';
      ontrack: unknown = null;
      onconnectionstatechange: unknown = null;
      addTrack(): void {}
      createDataChannel() {
        const sent: unknown[] = [];
        w.__voiceSent = sent;
        const channel = { readyState: 'open', send(data: string) { sent.push(JSON.parse(data)); }, onopen: null as null | (() => void), onmessage: null as null | ((e: { data: string }) => void) };
        w.__voiceChannel = channel;
        return channel;
      }
      async createOffer() {
        return { type: 'offer', sdp: '' };
      }
      // Never settles: the stub never reaches the server's voice:connect.
      setLocalDescription() {
        return new Promise(() => undefined);
      }
      close(): void {}
    }
    w.RTCPeerConnection = FakePeer;
  });
}

const emit = (win: Page, type: string, extra: Record<string, unknown> = {}) =>
  win.evaluate((event) => {
    const ch = (window as unknown as { __voiceChannel: { onmessage: (e: { data: string }) => void } }).__voiceChannel;
    ch.onmessage({ data: JSON.stringify(event) });
  }, { type, ...extra });

const highlighted = (win: Page, name: string) =>
  win.evaluate((n) => {
    const h = CSS.highlights.get(n);
    return h ? [...h].map((r) => r.toString()).join('') : null;
  }, name);

test('clicking voice chat turns the composer into a voice panel, and End brings it back', async ({ win }) => {
  await stubWebRtc(win);
  const button = win.getByRole('button', { name: 'Voice chat' });
  await expect(button).toBeVisible();
  const input = win.getByPlaceholder('Ask Stem…');

  await button.click();
  const panel = win.locator('.voice-panel');
  await expect(panel).toContainText('Connecting…');
  await expect(input).toBeHidden();

  await win.evaluate(() => (window as unknown as { __voiceChannel: { onopen: () => void } }).__voiceChannel.onopen());
  await expect(panel).toContainText('Listening');

  // The user talks: the panel shows what was heard as it is transcribed.
  await emit(win, 'input_audio_buffer.speech_started');
  await expect(panel).toContainText('Hearing you');
  await emit(win, 'conversation.item.input_audio_transcription.delta', { item_id: 'i1', delta: 'What is the weather ' });
  await emit(win, 'conversation.item.input_audio_transcription.delta', { item_id: 'i1', delta: 'in Bratislava?' });
  await expect(panel).toContainText('“What is the weather in Bratislava?”');
  await panel.screenshot({ path: test.info().outputPath('voice-panel-hearing.png') });
  await emit(win, 'input_audio_buffer.speech_stopped');

  // The voice model hands it to Stem; the reply streams into the chat and is read.
  await emit(win, 'response.function_call_arguments.done', {
    name: 'ask_stem',
    call_id: 'c1',
    arguments: JSON.stringify({ request: 'What is the weather in Bratislava this weekend? Should I take an umbrella on Sunday?' })
  });
  const reply = win.locator('.message-assistant:not(.activity-row) .message-body').last();
  await expect(reply).toContainText('Echo: What is the weather in Bratislava this weekend?');
  await expect
    .poll(() => win.evaluate(() => ((window as unknown as { __voiceSent: Array<{ type: string }> }).__voiceSent).filter((e) => e.type === 'response.create').length))
    .toBeGreaterThan(0);
  await emit(win, 'response.created', { response: { id: 'r1' } });
  await emit(win, 'output_audio_buffer.started', { response_id: 'r1' });
  await expect(panel).toContainText('Speaking');
  await expect.poll(() => highlighted(win, 'voice-reading')).toBe('Echo: What is the weather in Bratislava this weekend?');
  await win.screenshot({ path: test.info().outputPath('voice-window-speaking.png') });

  // Mute keeps the call; the panel says so.
  await panel.getByRole('button', { name: 'Mute' }).click();
  await expect(panel).toContainText('Muted');
  await panel.screenshot({ path: test.info().outputPath('voice-panel-muted.png') });
  await panel.getByRole('button', { name: 'Unmute' }).click();

  await emit(win, 'response.done');
  await emit(win, 'output_audio_buffer.stopped', { response_id: 'r1' });
  await expect.poll(() => highlighted(win, 'voice-reading')).toBeNull();

  await panel.getByRole('button', { name: 'End voice chat' }).click();
  await expect(panel).toHaveCount(0);
  await expect(input).toBeVisible();
  await expect(win.getByRole('button', { name: 'Voice chat' })).toHaveAttribute('aria-pressed', 'false');
});

test('a call that fails says why in the panel until dismissed', async ({ win }) => {
  await win.evaluate(() => {
    navigator.mediaDevices.getUserMedia = async () => {
      throw new DOMException('denied', 'NotAllowedError');
    };
  });
  await win.getByRole('button', { name: 'Voice chat' }).click();
  const panel = win.locator('.voice-failed');
  await expect(panel).toContainText('Voice chat ended');
  await expect(panel).toContainText('Stem may not use the microphone');
  await panel.screenshot({ path: test.info().outputPath('voice-panel-failed.png') });
  await panel.getByRole('button', { name: 'Dismiss' }).click();
  await expect(panel).toHaveCount(0);
});
