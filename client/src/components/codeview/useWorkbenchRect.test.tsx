import { act, render, waitFor } from '@testing-library/react';
import { useRef } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useWorkbenchRect } from './useWorkbenchRect';
import type { CodeViewApi, CodeViewSnapshotPart } from './codeViewModel';

const parts: CodeViewSnapshotPart[] = [
  { x: 0, y: 0, width: 100, height: 100, dataUrl: 'data:image/png;base64,AA==' },
];
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}
function api() {
  return {
    setRect: vi.fn(),
    snapshot: vi.fn(async () => parts),
    setOverlayHidden: vi.fn(async (_hidden: boolean) => {}),
  };
}
function Harness({
  bridge,
  held,
  active = true,
  layout = '',
}: {
  bridge: ReturnType<typeof api>;
  held: boolean;
  active?: boolean;
  layout?: string;
}) {
  const slot = useRef<HTMLDivElement>(null);
  const snapshots = useWorkbenchRect({
    api: bridge as unknown as CodeViewApi,
    slot,
    active,
    held,
    layoutKey: layout,
  });
  return (
    <div ref={slot}>
      {snapshots.map((part) => (
        <img key={part.dataUrl} src={part.dataUrl} alt="still" style={part.style} />
      ))}
    </div>
  );
}
beforeEach(() => {
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue({
    x: 0,
    y: 0,
    left: 0,
    top: 0,
    right: 100,
    bottom: 100,
    width: 100,
    height: 100,
  } as DOMRect);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('decodes and mounts images before hiding, and keeps them until native restore is acknowledged', async () => {
  const bridge = api();
  const decoded = deferred<void>();
  const restore = deferred<void>();
  const decode = vi.fn(() => decoded.promise);
  vi.stubGlobal(
    'Image',
    class {
      src = '';
      decode = decode;
    },
  );
  const view = render(<Harness bridge={bridge} held={false} />);
  await act(async () => {});
  bridge.setOverlayHidden.mockClear();
  view.rerender(<Harness bridge={bridge} held />);
  await waitFor(() => expect(decode).toHaveBeenCalled());
  expect(bridge.setOverlayHidden).not.toHaveBeenCalled();
  bridge.setOverlayHidden.mockImplementation(async (hidden) => {
    expect(view.queryByAltText('still')).not.toBeNull();
    if (!hidden) await restore.promise;
  });
  await act(async () => decoded.resolve());
  await waitFor(() => expect(bridge.setOverlayHidden).toHaveBeenCalledWith(true));
  view.rerender(<Harness bridge={bridge} held={false} />);
  await waitFor(() => expect(bridge.setOverlayHidden).toHaveBeenLastCalledWith(false));
  expect(view.queryByAltText('still')).not.toBeNull();
  await act(async () => restore.resolve());
  expect(view.queryByAltText('still')).toBeNull();
  vi.unstubAllGlobals();
});

it('invalidates a slow capture when the popup closes, without a late hide', async () => {
  const bridge = api();
  const capture = deferred<CodeViewSnapshotPart[]>();
  bridge.snapshot.mockReturnValue(capture.promise);
  const view = render(<Harness bridge={bridge} held />);
  await waitFor(() => expect(bridge.snapshot).toHaveBeenCalled());
  view.rerender(<Harness bridge={bridge} held={false} />);
  await act(async () => capture.resolve(parts));
  expect(bridge.setOverlayHidden).not.toHaveBeenCalledWith(true);
  expect(view.queryByAltText('still')).toBeNull();
});

it('serializes close/reopen against an in-flight hide, and never recaptures on divider resize', async () => {
  const bridge = api();
  const hidden = deferred<void>();
  bridge.setOverlayHidden.mockImplementation(async (value) => {
    if (value) await hidden.promise;
  });
  const view = render(<Harness bridge={bridge} held />);
  await waitFor(() => expect(bridge.setOverlayHidden).toHaveBeenCalledWith(true));
  view.rerender(<Harness bridge={bridge} held layout="resized" />);
  expect(bridge.snapshot).toHaveBeenCalledTimes(1);
  view.rerender(<Harness bridge={bridge} held={false} />);
  await act(async () => {});
  expect(bridge.setOverlayHidden).not.toHaveBeenCalledWith(false);
  await act(async () => hidden.resolve());
  await waitFor(() => expect(bridge.setOverlayHidden).toHaveBeenLastCalledWith(false));
});

it('hides without images when capture rejects and hides on route unmount', async () => {
  const bridge = api();
  bridge.snapshot.mockRejectedValue(new Error('capture failed'));
  const view = render(<Harness bridge={bridge} held />);
  await waitFor(() => expect(bridge.setOverlayHidden).toHaveBeenCalledWith(true));
  expect(view.queryByAltText('still')).toBeNull();
  view.unmount();
  expect(bridge.setRect).toHaveBeenLastCalledWith(null);
});

it('falls back to hiding the rectangle when the visibility IPC fails', async () => {
  const bridge = api();
  bridge.snapshot.mockRejectedValue(new Error('capture failed'));
  bridge.setOverlayHidden.mockRejectedValue(new Error('IPC missing'));
  render(<Harness bridge={bridge} held />);
  await waitFor(() => expect(bridge.setOverlayHidden).toHaveBeenCalledWith(true));
  act(() => window.dispatchEvent(new Event('resize')));
  expect(bridge.setRect).toHaveBeenLastCalledWith(null);
});

it('reuses the frozen image and focus when another popup opens before an in-flight hide finishes', async () => {
  const bridge = api();
  const hidden = deferred<void>();
  bridge.setOverlayHidden.mockImplementation(async (value) => {
    if (value) await hidden.promise;
  });
  const view = render(<Harness bridge={bridge} held />);
  await waitFor(() => expect(bridge.setOverlayHidden).toHaveBeenCalledWith(true));
  view.rerender(<Harness bridge={bridge} held={false} />);
  view.rerender(<Harness bridge={bridge} held />);
  await act(async () => hidden.resolve());
  expect(bridge.snapshot).toHaveBeenCalledTimes(1);
  expect(bridge.setOverlayHidden).not.toHaveBeenCalledWith(false);
  expect(view.queryByAltText('still')).not.toBeNull();
});

it('hides even when capture never settles', async () => {
  const bridge = api();
  bridge.snapshot.mockReturnValue(new Promise(() => {}));
  render(<Harness bridge={bridge} held />);
  await waitFor(() => expect(bridge.setOverlayHidden).toHaveBeenCalledWith(true), {
    timeout: 1500,
  });
});

it.each(['absent', 'failed'] as const)(
  'legacy visibility (%s) waits for capture and paint despite observer and resize delivery',
  async (mode) => {
    const bridge = api();
    if (mode === 'absent') Reflect.deleteProperty(bridge, 'setOverlayHidden');
    else bridge.setOverlayHidden.mockRejectedValue(new Error('old IPC'));
    let measure!: () => void;
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(callback: () => void) {
          measure = callback;
        }
        observe() {}
        disconnect() {}
      },
    );
    const capture = deferred<CodeViewSnapshotPart[]>();
    const decode = deferred<void>();
    vi.stubGlobal(
      'Image',
      class {
        src = '';
        decode = () => decode.promise;
      },
    );
    const view = render(<Harness bridge={bridge} held={false} />);
    await act(async () => {});
    bridge.snapshot.mockReturnValue(capture.promise);
    bridge.setRect.mockClear();
    view.rerender(<Harness bridge={bridge} held />);
    await waitFor(() => expect(bridge.snapshot).toHaveBeenCalled());
    act(() => {
      measure();
      window.dispatchEvent(new Event('resize'));
    });
    expect(bridge.setRect).not.toHaveBeenCalledWith(null);
    await act(async () => capture.resolve(parts));
    act(() => measure());
    expect(bridge.setRect).not.toHaveBeenCalledWith(null);
    await act(async () => decode.resolve());
    await waitFor(() => expect(bridge.setRect).toHaveBeenCalledWith(null));
    expect(view.queryByAltText('still')).not.toBeNull();
    bridge.setRect.mockClear();
    act(() => measure());
    expect(bridge.setRect.mock.calls.every(([rect]) => rect === null)).toBe(true);
    view.rerender(<Harness bridge={bridge} held={false} />);
    await waitFor(() =>
      expect(bridge.setRect).toHaveBeenLastCalledWith({ x: 0, y: 0, width: 100, height: 100 }),
    );
  },
);

it('retains the still throughout divider movement when capture resolves after a resize', async () => {
  const bridge = api();
  const capture = deferred<CodeViewSnapshotPart[]>();
  bridge.snapshot.mockReturnValue(capture.promise);
  const view = render(<Harness bridge={bridge} held />);
  await waitFor(() => expect(bridge.snapshot).toHaveBeenCalledTimes(1));
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue({
    x: 0,
    y: 0,
    left: 0,
    top: 0,
    width: 150,
    height: 100,
  } as DOMRect);
  act(() => window.dispatchEvent(new Event('resize')));
  expect(bridge.setRect).toHaveBeenLastCalledWith({ x: 0, y: 0, width: 150, height: 100 });
  expect(bridge.setOverlayHidden).not.toHaveBeenCalledWith(true);
  await act(async () => capture.resolve([{ ...parts[0], width: 150 }]));
  await waitFor(() => expect(bridge.setOverlayHidden).toHaveBeenCalledWith(true));
  expect(view.queryByAltText('still')).not.toBeNull();
  view.rerender(<Harness bridge={bridge} held layout="divider moved again" />);
  expect(view.queryByAltText('still')).not.toBeNull();
  expect(bridge.snapshot).toHaveBeenCalledTimes(1);
  view.rerender(<Harness bridge={bridge} held={false} />);
  await waitFor(() => expect(view.queryByAltText('still')).toBeNull());
});

it('keeps the delivered coordinate frame when the slot moves during image decoding', async () => {
  const bridge = api();
  bridge.snapshot.mockResolvedValue([{ ...parts[0], x: 50, width: 50 }]);
  const decoded = deferred<void>();
  const decode = vi.fn(() => decoded.promise);
  vi.stubGlobal(
    'Image',
    class {
      src = '';
      decode = decode;
    },
  );
  const view = render(<Harness bridge={bridge} held />);
  await waitFor(() => expect(decode).toHaveBeenCalled());
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue({
    x: 200,
    y: 100,
    left: 200,
    top: 100,
    width: 200,
    height: 200,
  } as DOMRect);
  act(() => window.dispatchEvent(new Event('resize')));
  await act(async () => decoded.resolve());
  await waitFor(() => expect(bridge.setOverlayHidden).toHaveBeenCalledWith(true));
  expect(view.getByAltText('still')).toHaveStyle({
    left: '50%',
    top: '0%',
    width: '50%',
    height: '100%',
  });
  expect(bridge.snapshot).toHaveBeenCalledTimes(1);
});

it('uses the host frame when a later slot report overtakes the capture response', async () => {
  const bridge = api();
  const capture = deferred<CodeViewSnapshotPart[]>();
  bridge.snapshot.mockReturnValue(capture.promise);
  const view = render(<Harness bridge={bridge} held />);
  await waitFor(() => expect(bridge.snapshot).toHaveBeenCalled());
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue({
    x: 200,
    y: 100,
    left: 200,
    top: 100,
    width: 200,
    height: 200,
  } as DOMRect);
  act(() => window.dispatchEvent(new Event('resize')));
  await act(async () =>
    capture.resolve([
      {
        ...parts[0],
        x: 50,
        width: 50,
        frame: { x: 0, y: 0, width: 100, height: 100 },
      },
    ]),
  );
  await waitFor(() => expect(bridge.setOverlayHidden).toHaveBeenCalledWith(true));
  expect(view.getByAltText('still')).toHaveStyle({
    left: '50%',
    top: '0%',
    width: '50%',
    height: '100%',
  });
});
