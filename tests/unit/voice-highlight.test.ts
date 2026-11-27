import { describe, expect, it } from 'vitest';
import { locate, passageKey } from '../../src/renderer/chat/voiceHighlight';

describe('voice highlight matching', () => {
  it('keys a passage on its visible letters and digits', () => {
    expect(passageKey('**Saturday** is dry, see [the forecast](https://x.sk/a?b=1).')).toBe('saturdayisdryseetheforecast');
    expect(passageKey('Teplota 9 °C — dáždnik!')).toBe('teplota9cdáždnik');
  });

  it('finds the latest occurrence, exactly or by its ends', () => {
    const key = passageKey('Saturday is dry. Sunday is wet. Saturday is dry.');
    expect(locate(key, passageKey('Saturday is dry.'))).toEqual([24, 36]);
    expect(locate(key, '')).toBeNull();
    expect(locate(key, 'snow')).toBeNull();
    // A footnote the chat renders as a superscript number: matched by the passage's ends.
    const written = passageKey('Saturday looks dry and partly sunny across the region[^note] while Sunday turns wet from mid-morning with rain.');
    const shown = passageKey('Saturday looks dry and partly sunny across the region² while Sunday turns wet from mid-morning with rain.');
    expect(written).not.toBe(shown);
    expect(locate(shown, written)).toEqual([0, shown.length - 1]);
  });
});
