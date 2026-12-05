import { render, waitFor } from '@testing-library/react';
import { vi } from 'vitest';

const mermaidMock = vi.hoisted(() => ({
  initialize: vi.fn(),
  render: vi.fn(),
}));

vi.mock('mermaid', () => ({ default: mermaidMock }));

import MermaidDiagram, { loadMermaid, sanitizeMermaidSvg } from './MermaidDiagram';

// What a permissive render could hand back for a label like
// A["<img src=x onerror=alert(1)>"]: live HTML inside a foreignObject.
const HOSTILE_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg"><g class="node"><foreignObject width="10" height="10">' +
  '<div xmlns="http://www.w3.org/1999/xhtml"><span class="nodeLabel">' +
  '<img src="x" onerror="window.__pwned=1">label<script>window.__pwned=2</script>' +
  '</span></div></foreignObject></g><script>window.__pwned=3</script></svg>';

describe('MermaidDiagram', () => {
  it('initializes mermaid with securityLevel strict', async () => {
    await loadMermaid();
    expect(mermaidMock.initialize).toHaveBeenCalledWith(
      expect.objectContaining({ securityLevel: 'strict' }),
    );
  });

  it('renders no live script from an HTML label', async () => {
    mermaidMock.render.mockResolvedValue({ svg: HOSTILE_SVG });
    const { getByTestId } = render(
      <MermaidDiagram source={'flowchart TD\n  A["<img src=x onerror=alert(1)>"]'} />,
    );
    const host = getByTestId('mermaid-diagram');
    await waitFor(() => expect(host.querySelector('svg')).not.toBeNull());

    expect(host.querySelector('script')).toBeNull();
    for (const el of Array.from(host.querySelectorAll('*'))) {
      for (const attr of Array.from(el.attributes)) {
        expect(attr.name.toLowerCase().startsWith('on')).toBe(false);
      }
    }
    expect(host.textContent).toContain('label');
    expect((window as any).__pwned).toBeUndefined();
  });

  it('keeps foreignObject labels and dominant-baseline text', () => {
    const out = sanitizeMermaidSvg(
      '<svg xmlns="http://www.w3.org/2000/svg"><text dominant-baseline="middle">t</text>' +
        '<foreignObject><div xmlns="http://www.w3.org/1999/xhtml"><span>ok</span></div></foreignObject></svg>',
    );
    expect(out).toContain('dominant-baseline="middle"');
    expect(out.toLowerCase()).toContain('foreignobject');
    expect(out).toContain('<span>ok</span>');
  });
});
