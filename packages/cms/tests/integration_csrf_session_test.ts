// CSRF session binding integration tests
// Tokens scraped from one session (or from the public login page) must not
// authorize a state change in another

import { assertEquals, assertExists, assertStringIncludes } from '@std/assert';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { eq, sql } from 'drizzle-orm';
import {
  adminUsers,
  AUTH_SECRET,
  createAdminUsersTable,
  createBasicTables,
  createFormData,
  schemaWithAuth,
  TEST_CSRF_SECRET,
  users,
} from './integration_helpers.ts';
import { createCmsHandler } from '../mod.ts';
import { hashPassword, PasswordProvider } from '@hotsauce/auth';

Deno.test('integration: CSRF session binding tests', async (t) => {
  const client = new PGlite();
  const db = drizzle(client, { schema: schemaWithAuth });

  await createBasicTables(db);
  await createAdminUsersTable(db);

  async function resetDb() {
    await db.execute(
      sql`TRUNCATE TABLE posts, users, admin_users RESTART IDENTITY CASCADE`,
    );
    await db.insert(adminUsers).values([
      {
        email: 'alice@example.com',
        passwordHash: await hashPassword('alice-password'),
        role: 'admin',
      },
      {
        email: 'bob@example.com',
        passwordHash: await hashPassword('bob-password'),
        role: 'admin',
      },
    ]);
    await db.insert(users).values({ email: 'u@example.com', name: 'Target' });
  }

  const handler = createCmsHandler({
    csrfSecret: TEST_CSRF_SECRET,
    db,
    schema: schemaWithAuth,
    basePath: '/admin',
    auth: {
      secret: AUTH_SECRET,
      provider: new PasswordProvider({
        db,
        usersTable: adminUsers,
        identityColumn: 'email',
        passwordColumn: 'passwordHash',
        roleColumn: 'role',
      }),
    },
    policies: 'dangerously-open',
  });

  async function scrapeCsrfToken(path: string, cookie?: string) {
    const res = await handler(
      new Request(`http://localhost${path}`, {
        headers: cookie ? { Cookie: cookie } : {},
      }),
    );
    assertEquals(res.status, 200);
    const match = (await res.text()).match(/name="__cms_csrf" value="([^"]+)"/);
    assertExists(match, `CSRF token should be in ${path}`);
    return match[1]!;
  }

  async function login(identity: string, password: string) {
    const res = await handler(
      new Request('http://localhost/admin/login', {
        method: 'POST',
        body: createFormData({
          identity,
          password,
          __cms_csrf: await scrapeCsrfToken('/admin/login'),
        }),
      }),
    );
    assertEquals(res.status, 302);
    const match = res.headers.get('Set-Cookie')?.match(/cms_token=([^;]+)/);
    assertExists(match, 'Login should set the auth cookie');
    return `cms_token=${match[1]}`;
  }

  function postDelete(csrfToken: string, cookie: string) {
    return handler(
      new Request('http://localhost/admin/users/1/delete', {
        method: 'POST',
        headers: { Cookie: cookie },
        body: createFormData({ __cms_csrf: csrfToken }),
      }),
    );
  }

  function postPasswordChange(csrfToken: string, cookie: string) {
    return handler(
      new Request('http://localhost/admin/account/password', {
        method: 'POST',
        headers: { Cookie: cookie },
        body: createFormData({
          __cms_csrf: csrfToken,
          current_password: 'alice-password',
          new_password: 'changed-password',
          confirm_password: 'changed-password',
        }),
      }),
    );
  }

  async function alicePasswordHash() {
    const [row] = await db.select().from(adminUsers).where(
      eq(adminUsers.email, 'alice@example.com'),
    );
    return row?.passwordHash;
  }

  await t.step('login page token is rejected on delete', async () => {
    await resetDb();
    const alice = await login('alice@example.com', 'alice-password');
    const loginPageToken = await scrapeCsrfToken('/admin/login');

    const res = await postDelete(loginPageToken, alice);

    assertEquals(res.status, 303);
    assertStringIncludes(
      res.headers.get('Location') ?? '',
      '_flash=delete_csrf_error',
    );
    assertEquals((await db.select().from(users)).length, 1);
  });

  await t.step('login page token is rejected on an account route', async () => {
    await resetDb();
    const alice = await login('alice@example.com', 'alice-password');
    const hashBefore = await alicePasswordHash();
    const loginPageToken = await scrapeCsrfToken('/admin/login');

    const res = await postPasswordChange(loginPageToken, alice);

    assertEquals(res.status, 403);
    assertEquals(await alicePasswordHash(), hashBefore);
  });

  await t.step('token issued to another user is rejected', async () => {
    await resetDb();
    const alice = await login('alice@example.com', 'alice-password');
    const bob = await login('bob@example.com', 'bob-password');
    const aliceToken = await scrapeCsrfToken('/admin/users/1', alice);

    const deleteRes = await postDelete(aliceToken, bob);
    assertEquals(deleteRes.status, 303);
    assertStringIncludes(
      deleteRes.headers.get('Location') ?? '',
      '_flash=delete_csrf_error',
    );
    assertEquals((await db.select().from(users)).length, 1);

    const accountToken = await scrapeCsrfToken('/admin/account/password', bob);
    const hashBefore = await alicePasswordHash();
    const passwordRes = await postPasswordChange(accountToken, alice);
    assertEquals(passwordRes.status, 403);
    assertEquals(await alicePasswordHash(), hashBefore);
  });

  await t.step('token issued to the same session is accepted', async () => {
    await resetDb();
    const alice = await login('alice@example.com', 'alice-password');

    const deleteToken = await scrapeCsrfToken('/admin/users/1', alice);
    const deleteRes = await postDelete(deleteToken, alice);
    assertEquals(deleteRes.status, 303);
    assertStringIncludes(
      deleteRes.headers.get('Location') ?? '',
      '_flash=delete_success',
    );
    assertEquals((await db.select().from(users)).length, 0);

    const accountToken = await scrapeCsrfToken(
      '/admin/account/password',
      alice,
    );
    const hashBefore = await alicePasswordHash();
    const passwordRes = await postPasswordChange(accountToken, alice);
    assertEquals(passwordRes.status, 302);
    assertEquals(
      passwordRes.headers.get('Location'),
      '/admin/account?success=password_changed',
    );
    assertEquals((await alicePasswordHash()) !== hashBefore, true);
  });

  await client.close();
});
