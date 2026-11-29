// Core Form Body Size Tests
// Verifies that the built-in create/update/delete forms cap the request body:
// an early Content-Length reject, plus a streaming byte cap that aborts
// mid-transfer for chunked bodies, both answered with 413.

import { assertEquals, assertStringIncludes } from '@std/assert';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import {
  createBasicTables,
  createProfilesTable,
  generateSourceToken,
  posts,
  profiles,
  schema,
  schemaWithFiles,
  SOURCE,
  TEST_CSRF_SECRET,
  users,
} from './integration_helpers.ts';
import { createCmsHandler } from '../mod.ts';
import { generateCsrfToken } from '../csrf.ts';
import { FORM_MAX_BODY } from '../http.ts';

Deno.test('core forms: request body size enforcement', async (t) => {
  const client = new PGlite();
  const db = drizzle(client, { schema });
  await createBasicTables(db);
  const [author] = await db.insert(users).values({
    email: 'author@example.com',
    name: 'Author',
  }).returning();

  const csrfToken = await generateCsrfToken(TEST_CSRF_SECRET);
  const sourceToken = await generateSourceToken(SOURCE.CMS, TEST_CSRF_SECRET);

  const handler = createCmsHandler({
    csrfSecret: TEST_CSRF_SECRET,
    auth: 'dangerously-open',
    policies: 'dangerously-open',
    db,
    schema,
    basePath: '/admin',
  });

  await t.step('long text under the cap still saves', async () => {
    // Well over the 200KB plugin route default, under the form cap.
    const body = 'x'.repeat(1024 * 1024);
    const form = new URLSearchParams({
      __cms_csrf: csrfToken,
      __cms_source: sourceToken,
      title: 'Long post',
      body,
      authorId: String(author!.id),
    });
    const res = await handler(
      new Request('http://localhost/admin/posts/new', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: form.toString(),
      }),
    );
    assertEquals(res.status, 303);
    const [saved] = await db.select().from(posts);
    assertEquals(saved?.body?.length, body.length);
  });

  await t.step(
    'create with Content-Length over the cap returns 413 (header fast-path)',
    async () => {
      const form = new URLSearchParams({
        __cms_csrf: csrfToken,
        title: 'Small post',
        authorId: String(author!.id),
      });
      const res = await handler(
        new Request('http://localhost/admin/posts/new', {
          method: 'POST',
          headers: {
            'content-type': 'application/x-www-form-urlencoded',
            'content-length': String(FORM_MAX_BODY + 1),
          },
          body: form.toString(),
        }),
      );
      assertEquals(res.status, 413);
      assertStringIncludes(await res.text(), 'Request body too large');
    },
  );

  await t.step(
    'chunked update body over the cap returns 413 without reading it all',
    async () => {
      const [post] = await db.select().from(posts);
      const chunk = new TextEncoder().encode('&body=' + 'x'.repeat(65536 - 6));
      const totalChunks = 1024; // 64MB if nothing stops the read
      let pulledChunks = 0;
      let cancelled = false;
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (++pulledChunks > totalChunks) {
            controller.close();
            return;
          }
          controller.enqueue(chunk);
        },
        cancel() {
          cancelled = true;
        },
      });
      const req = new Request(`http://localhost/admin/posts/${post!.id}`, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: stream,
        // @ts-ignore: duplex is required for streaming request bodies
        duplex: 'half',
      });
      assertEquals(req.headers.get('content-length'), null);

      const res = await handler(req);

      assertEquals(res.status, 413);
      assertEquals(cancelled, true);
      // The cap is crossed on chunk 41; the pipe may read one ahead.
      assertEquals(pulledChunks <= Math.ceil(FORM_MAX_BODY / 65536) + 2, true);
    },
  );

  await t.step(
    'delete with Content-Length over the cap returns 413',
    async () => {
      const [post] = await db.select().from(posts);
      const res = await handler(
        new Request(`http://localhost/admin/posts/${post!.id}/delete`, {
          method: 'POST',
          headers: {
            'content-type': 'application/x-www-form-urlencoded',
            'content-length': String(FORM_MAX_BODY + 1),
          },
          body: new URLSearchParams({ __cms_csrf: csrfToken }).toString(),
        }),
      );
      assertEquals(res.status, 413);
      assertEquals((await db.select().from(posts)).length, 1);
    },
  );
});

Deno.test('core forms: multipart cap follows file maxSize', async (t) => {
  const client = new PGlite();
  const db = drizzle(client, { schema: schemaWithFiles });
  await createProfilesTable(db);

  const csrfToken = await generateCsrfToken(TEST_CSRF_SECRET);
  const sourceToken = await generateSourceToken(SOURCE.CMS, TEST_CSRF_SECRET);

  const handler = createCmsHandler({
    csrfSecret: TEST_CSRF_SECRET,
    auth: 'dangerously-open',
    policies: 'dangerously-open',
    db,
    schema: schemaWithFiles,
    basePath: '/admin',
  });

  await t.step('file within maxSize still uploads', async () => {
    // `document` allows 1MB; the cap leaves room for it on top of the fields.
    const formData = new FormData();
    formData.append('__cms_csrf', csrfToken);
    formData.append('__cms_source', sourceToken);
    formData.append('name', 'With document');
    formData.append(
      'document',
      new Blob([new Uint8Array(1024 * 1024)], { type: 'application/pdf' }),
      'doc.pdf',
    );
    const res = await handler(
      new Request('http://localhost/admin/profiles/new', {
        method: 'POST',
        body: formData,
      }),
    );
    assertEquals(res.status, 303);
    const [profile] = await db.select().from(profiles);
    assertEquals(
      (profile?.document as { size: number } | null)?.size,
      1024 * 1024,
    );
  });

  await t.step(
    'body over the form cap plus every file maxSize returns 413',
    async () => {
      // avatar (200KB default) + document (1MB) on top of the form cap.
      const cap = FORM_MAX_BODY + 200_000 + 1024 * 1024;
      const formData = new FormData();
      formData.append('__cms_csrf', csrfToken);
      formData.append('__cms_source', sourceToken);
      formData.append('name', 'Too big');
      formData.append(
        'document',
        new Blob([new Uint8Array(cap + 1)], { type: 'application/pdf' }),
        'doc.pdf',
      );
      const res = await handler(
        new Request('http://localhost/admin/profiles/new', {
          method: 'POST',
          body: formData,
        }),
      );
      assertEquals(res.status, 413);
      assertEquals((await db.select().from(profiles)).length, 1);
    },
  );
});
