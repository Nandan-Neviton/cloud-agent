// The safe markdown renderer inside index.html, run in a bare VM context (no DOM needed).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readRoot } from './helpers.mjs';

// Extract the "Safe markdown renderer" section of the inline script and evaluate it alone.
const html = readRoot('index.html');
const start = html.indexOf('  function stripComments(');
const end = html.indexOf('  window.__renderMarkdown = renderMarkdown;');
assert.ok(start > 0 && end > start, 'renderer section not found in index.html');
const ctx = vm.createContext({});
vm.runInContext(html.slice(html.lastIndexOf('function escapeHtml', start), end) + '\n;this.md = renderMarkdown;', ctx);
const md = (s) => ctx.md(s);

// Only these tags may appear, and only href/target/rel/type/checked/disabled attributes.
function assertSafe(out, input) {
  for (const [, tag, attrs] of out.matchAll(/<([a-z0-9]+)([^>]*)>/gi)) {
    assert.match(tag, /^(p|br|strong|em|del|code|pre|ul|ol|li|h[1-6]|blockquote|hr|a|input)$/i, `tag <${tag}> from ${input}`);
    for (const [, name] of attrs.matchAll(/\s([a-z-]+)=/gi)) {
      assert.match(name, /^(href|target|rel|type|checked|disabled|class|start)$/i, `attr ${name} from ${input}`);
    }
  }
  for (const [, href] of out.matchAll(/href="([^"]*)"/g)) assert.match(href, /^https?:\/\//i, `href ${href} from ${input}`);
}

const NASTY = [
  '<script>alert(1)</script>',
  '<img src=x onerror=alert(1)>',
  '**<img src=x onerror=alert(1)>**',
  '[x](javascript:alert(1))',
  '[x](JaVaScRiPt:alert(1))',
  '[x](&#106;avascript:alert(1))',
  '[x](data:text/html,<script>alert(1)</script>)',
  '[x](https://a.com" onmouseover="alert(1))',
  '[x](https://a.com"onmouseover="alert(1))',
  "[x](https://a.com'onmouseover='alert(1))",
  '[a [b](https://x)](javascript:alert(1))',
  '[x](https://a`b`)',
  'https://a.com/"><script>alert(1)</script>',
  '`<b>` and ```\n<script>\n```',
  '```\nunterminated <svg onload=alert(1)>',
  '# <svg onload=alert(1)>',
  '<!-- hidden --><a href="javascript:alert(1)">x</a>',
  '<!-- unterminated <script>alert(1)</script>',
  '- [x] <iframe src=//evil>',
  '\u0000 0\u0001 [x](https://ok.com)',
];

test('markdown renderer: nasty inputs produce only safe tags, attributes and http(s) links', () => {
  for (const input of NASTY) assertSafe(md(input), JSON.stringify(input));
});

test('markdown renderer: basic formatting', () => {
  assert.match(md('## Title'), /<h\d>Title<\/h\d>/);
  assert.match(md('**b** _i_ `c`'), /<strong>b<\/strong> <em>i<\/em> <code>c<\/code>/);
  assert.match(md('- one\n- two'), /<ul><li>one<\/li><li>two<\/li><\/ul>/);
  assert.match(md('1. one\n2. two'), /<ol[^>]*><li>one<\/li><li>two<\/li><\/ol>/);
  assert.match(md('[GitHub](https://github.com)'), /<a href="https:\/\/github.com" target="_blank" rel="noopener noreferrer">GitHub<\/a>/);
  assert.doesNotMatch(md('[x](javascript:alert(1))'), /<a /);
});

test('markdown renderer: comments are removed outside code but kept (escaped) inside fences', () => {
  assert.equal(md('a <!-- answered --> b').includes('answered'), false);
  const out = md('```\n<!-- keep me -->\n```');
  assert.match(out, /<pre><code>&lt;!-- keep me --&gt;<\/code><\/pre>/);
});
