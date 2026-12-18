// @vitest-environment node
import { afterEach, expect, it, vi } from "vitest";
import { createVoiceCapture } from "./voiceCapture";

afterEach(() => vi.unstubAllGlobals());

it("streams quiet PCM too, keeps chunk samples in order, and releases the audio graph immediately", async () => {
  const source = { connect: vi.fn(), disconnect: vi.fn() };
  const mute = { gain: { value: 1 }, connect: vi.fn(), disconnect: vi.fn() };
  const context = { sampleRate: 16_000, resume: vi.fn().mockResolvedValue(undefined), close: vi.fn().mockResolvedValue(undefined), audioWorklet: { addModule: vi.fn().mockResolvedValue(undefined) }, createMediaStreamSource: () => source, createGain: () => mute, destination: {} };
  const node = { port: { onmessage: null as null | ((event: { data: Float32Array }) => void), close: vi.fn() }, connect: vi.fn(), disconnect: vi.fn(), onprocessorerror: null };
  vi.stubGlobal("AudioContext", vi.fn(function () { return context; }));
  vi.stubGlobal("AudioWorkletNode", vi.fn(function () { return node; }));
  const emit = vi.fn();
  const fail = vi.fn();
  const level = vi.fn();
  const capture = createVoiceCapture(emit, fail, level);
  await capture.start({} as MediaStream);
  const receive = node.port.onmessage!;
  for (let index = 0; index < 4; index += 1) receive({ data: new Float32Array(1600) });
  expect(emit).toHaveBeenCalledTimes(1);
  expect(emit.mock.calls[0][0].size).toBe(44 + 6400 * 2);
  expect(mute.gain.value).toBe(0);
  expect(level.mock.calls.map(([value]) => value)).toEqual([0, 0, 0, 0]);
  receive({ data: new Float32Array(1600).fill(0.01) });
  const quiet = level.mock.lastCall![0];
  receive({ data: new Float32Array(1600).fill(0.1) });
  expect(level.mock.lastCall![0]).toBeGreaterThan(quiet);
  receive({ data: new Float32Array(1600).fill(1) });
  expect(level.mock.lastCall![0]).toBe(1);
  receive({ data: new Float32Array(1600) });
  expect(level.mock.lastCall![0]).toBeGreaterThan(0);
  expect(level.mock.lastCall![0]).toBeLessThan(1);
  capture.close(); capture.close();
  expect(level.mock.lastCall![0]).toBe(0);
  const meterCalls = level.mock.calls.length;
  for (let index = 0; index < 4; index += 1) receive({ data: new Float32Array(1600).fill(0.1) });
  expect(emit).toHaveBeenCalledTimes(2);
  expect(level).toHaveBeenCalledTimes(meterCalls);
  expect(node.port.close).toHaveBeenCalledOnce();
  expect(context.close).toHaveBeenCalledOnce();
  expect(source.disconnect).toHaveBeenCalled();
  expect(fail).not.toHaveBeenCalled();
});
