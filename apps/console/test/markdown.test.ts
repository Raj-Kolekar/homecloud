import { test } from 'node:test';
import assert from 'node:assert/strict';
import { inline, parseMarkdown } from '../src/markdown.ts';

test('inline: bold, code and italic; source numbers are dropped; stars that mean nothing stay', () => {
  assert.deepEqual(inline('1. **WebsiteEC2Instance**: Added `Name`, [1][2] ok'.slice(3)), [{ t: 'bold', text: 'WebsiteEC2Instance' }, { t: 'text', text: ': Added ' }, { t: 'code', text: 'Name' }, { t: 'text', text: ', ok' }]);
  assert.deepEqual(inline('It works [1].'), [{ t: 'text', text: 'It works.' }]);
  assert.deepEqual(inline('`a[1]` and 2 * 3 * 4'), [{ t: 'code', text: 'a[1]' }, { t: 'text', text: ' and 2 * 3 * 4' }]);
  assert.deepEqual(inline('`**not bold**`'), [{ t: 'code', text: '**not bold**' }]);
  assert.deepEqual(inline('*really* **`hc`**'), [{ t: 'italic', text: 'really' }, { t: 'text', text: ' ' }, { t: 'bold', text: 'hc' }]);
  assert.deepEqual(inline('HC_API_URL and snake_case'), [{ t: 'text', text: 'HC_API_URL and snake_case' }]);
  assert.deepEqual(inline('**half'), [{ t: 'text', text: '**half' }], 'still streaming');
});

test('blocks: the answer from the owner\'s screenshot', () => {
  const b = parseMarkdown("### Explanation of Changes:\n1. **Web**: Added `Name`\n2. **Db**: Added `IOPS`\n\n### Deploying the Template:\nOnce you have this file:\n\n```bash\nhc stack deploy hc-light-website -f templates/hc-light-website.yaml\n```");
  assert.deepEqual(b.map((x) => x.t), ['h', 'list', 'h', 'p', 'code']);
  assert.equal(b[1]!.t === 'list' && b[1]!.ordered && b[1]!.items.length, 2);
  assert.deepEqual(b[4], { t: 'code', lang: 'bash', text: 'hc stack deploy hc-light-website -f templates/hc-light-website.yaml' });
});

test('blocks: YAML keeps its indentation and comments, also before the closing fence arrives', () => {
  const yaml = 'Resources:\n  Web:\n    # a comment\n    Type: HC::ECS::Service\n\n  Db:\n    - { a: 1 }';
  assert.deepEqual(parseMarkdown(`Here:\n\`\`\`yaml\n${yaml}\n\`\`\`\nDone.`), [{ t: 'p', lines: [[{ t: 'text', text: 'Here:' }]] }, { t: 'code', lang: 'yaml', text: yaml }, { t: 'p', lines: [[{ t: 'text', text: 'Done.' }]] }]);
  assert.deepEqual(parseMarkdown('```yaml\nResources:\n  W'), [{ t: 'code', lang: 'yaml', text: 'Resources:\n  W' }]);
  const inList = parseMarkdown('1. Run:\n   ```bash\n   hc stack list\n     x\n   ```\n2. Next');
  assert.deepEqual(inList.map((x) => x.t), ['list', 'code', 'list']);
  assert.equal(inList[1]!.t === 'code' && inList[1]!.text, 'hc stack list\n  x');
  assert.equal(inList[2]!.t === 'list' && inList[2]!.start, 2, 'numbering goes on');
});

test('blocks: nested lists, tables, rules; every prefix of an answer parses', () => {
  const md = '- a\n  - b\n- c\n\n| A | B |\n|---|---|\n| `x` | **y** |\n\n---\nend';
  assert.deepEqual(parseMarkdown(md).map((x) => x.t), ['list', 'table', 'hr', 'p']);
  const l = parseMarkdown(md)[0]!;
  assert.deepEqual(l.t === 'list' && l.items.map((i) => i.depth), [0, 1, 0]);
  for (let i = 0; i <= md.length; i++) parseMarkdown(md.slice(0, i));
  const t = Date.now(); parseMarkdown('*'.repeat(20_000)); parseMarkdown('['.repeat(20_000)); parseMarkdown('**a'.repeat(6000)); parseMarkdown('`'.repeat(5000));
  assert.ok(Date.now() - t < 2000, 'odd input is not slow');
});
