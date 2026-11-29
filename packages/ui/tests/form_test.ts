// Tests for form wrapper components

import { assert, assertStringIncludes } from '@std/assert';
import { deleteForm } from '../forms/form.ts';

Deno.test('deleteForm: does not use an inline onsubmit handler', () => {
  const result = deleteForm({ action: '/admin/posts/1/delete' });

  assert(!result.includes('onsubmit'));
  assertStringIncludes(
    result,
    'data-confirm="Are you sure you want to delete this record?"',
  );
});

Deno.test('deleteForm: escapes confirmMessage in data-confirm', () => {
  const result = deleteForm({
    action: '/admin/posts/1/delete',
    confirmMessage: `Can't undo "this" <b>`,
  });

  assertStringIncludes(
    result,
    'data-confirm="Can&#039;t undo &quot;this&quot; &lt;b&gt;"',
  );
  assert(!result.includes('<b>'));
});
