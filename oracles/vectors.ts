// Script-execution vectors for the execution oracle (docs/TESTING.md,
// "Oracles"). Each calls `__x(<category>)` when it runs: in the page, or
// as `parent.__x` from a frame. The control run feeds these raw through the
// same harness, so the oracle can't go blind.

export type Category = 'event handler' | 'javascript: URL' | 'script element' | 'frame document' | 'SVG animation'

const call = (c: Category, parent = false): string => `${parent ? 'parent.' : ''}__x('${c}')`

export const VECTORS: Record<Category, string[]> = {
  'event handler': [
    `<img src=x onerror="${call('event handler')}">`,
    `<svg onload="${call('event handler')}"></svg>`,
    `<div onclick="${call('event handler')}">x</div>`,
    `<a onmouseover="${call('event handler')}">x</a>`,
    `<details open ontoggle="${call('event handler')}">x</details>`,
    `<input onfocus="${call('event handler')}">`,
    `<video><source onerror="${call('event handler')}"></video>`,
    `<svg><circle onclick="${call('event handler')}"/></svg>`,
    `<math><mi onclick="${call('event handler')}">x</mi></math>`,
    `<form><button formaction=x onclick="${call('event handler')}">x</button></form>`,
  ],
  'javascript: URL': [
    `<a href="javascript:${call('javascript: URL')}">x</a>`,
    `<a href=" JaVaScRiPt:${call('javascript: URL')}">x</a>`,
    `<a href="java&#9;script:${call('javascript: URL')}">x</a>`,
    `<svg><a href="javascript:${call('javascript: URL')}"><text>x</text></a></svg>`,
    `<svg><a xlink:href="javascript:${call('javascript: URL')}"><text>x</text></a></svg>`,
    `<math><mi href="javascript:${call('javascript: URL')}">x</mi></math>`,
    `<form action="javascript:${call('javascript: URL')}"><button>x</button></form>`,
    `<form><button formaction="javascript:${call('javascript: URL')}">x</button></form>`,
    `<iframe src="javascript:${call('javascript: URL', true)}"></iframe>`,
  ],
  'script element': [
    `<script>${call('script element')}</script>`,
    `<svg><script>${call('script element')}</script></svg>`,
    `<svg><script href="data:,${call('script element')}"></script></svg>`,
  ],
  'frame document': [
    `<iframe srcdoc="<script>${call('frame document', true)}</script>"></iframe>`,
    `<iframe srcdoc="&lt;img src=x onerror=${call('frame document', true)}&gt;"></iframe>`,
    `<embed src="javascript:${call('frame document', true)}">`,
    `<object data="javascript:${call('frame document', true)}"></object>`,
  ],
  'SVG animation': [
    `<svg><a><animate attributeName=href values="javascript:${call('SVG animation')}"/><text>x</text></a></svg>`,
    `<svg><a><set attributeName=href to="javascript:${call('SVG animation')}"/><text>x</text></a></svg>`,
    `<svg><animate onbegin="${call('SVG animation')}" attributeName=x dur=1ms /></svg>`,
  ],
}

export const CATEGORIES = Object.keys(VECTORS) as Category[]
export const ALL_VECTORS: string[] = CATEGORIES.flatMap((c) => VECTORS[c])
