import { describe, expect, it } from 'vitest';
import { modelVersionUpsertSchema2 } from '~/server/schema/model-version.schema';
import { modelUpsertSchema } from '~/server/schema/model.schema';
import { htmlEdited } from '~/server/utils/moderator-edit-activity';

// Stored descriptions as rows hold them, some written before today's sanitizer; a form save resends
// each through the schema. Comparing after one pass per side reads one of these as an edit.
const storedShapes = [
  '<script>a</script><p>x</p>',
  '<p>hello</p>',
  '<p>a &amp; b</p>',
  '<p>a & b</p>',
  '<p>it\'s "q"</p>',
  '<p>a<br>b</p>',
  '<p>a<br/>b</p>',
  '<P>U</P>',
  '<p style="color: red">x</p>',
  '<p>a&nbsp;b</p>',
  '# T\n\n*md*',
  '<p></p>',
  '<a href="https://civitai.com/models/1">l</a>',
  '<img src="https://image.civitai.com/x.jpg">',
  '<a href="https://x.com" target="_blank" rel="nofollow">x</a><table><tr><td>1</td></tr></table>',
];

describe.each([
  ['model description', modelUpsertSchema.shape.description],
  ['model sfwDescription', modelUpsertSchema.shape.sfwDescription],
  ['version description', modelVersionUpsertSchema2.shape.description],
])('htmlEdited on the %s sanitizer', (_label, sanitizer) => {
  const pass = (value: string) => String(sanitizer.parse(value) ?? '');

  it.each(storedShapes)('reads a resave of %j as unedited', (stored) => {
    expect(htmlEdited(sanitizer, stored, pass(stored))).toBe(false);
  });

  it.each(storedShapes)('reads an added paragraph on %j as an edit', (stored) => {
    expect(htmlEdited(sanitizer, stored, pass(`${stored}<p>edit</p>`))).toBe(true);
  });

  it('treats a description left out of the save as unedited', () => {
    expect(htmlEdited(sanitizer, '<p>x</p>', undefined)).toBe(false);
  });

  it('reads a cleared description as an edit', () => {
    expect(htmlEdited(sanitizer, '<p>x</p>', null)).toBe(true);
  });
});
