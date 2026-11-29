// JWT Auth Integration Tests
// Tests authentication flows with real database

import { assertEquals, assertExists, assertStringIncludes } from '@std/assert';
import { PGlite } from '@electric-sql/pglite';
import { pgTable, serial, text, varchar } from 'drizzle-orm/pg-core';
import { drizzle } from 'drizzle-orm/pglite';
import { sql } from 'drizzle-orm';
import {
  adminUsers,
  AUTH_SECRET,
  createAdminUsersTable,
  createBasicTables,
  createFormData,
  schemaWithAuth,
  TEST_CSRF_SECRET,
} from './integration_helpers.ts';
import { createCmsHandler } from '../mod.ts';
import {
  createJwtPayload,
  hashPassword,
  PasswordProvider,
  signJwt,
} from '@hotsauce/auth';

Deno.test('integration: JWT auth tests', async (t) => {
  // Create single PGlite instance for all auth tests
  const client = new PGlite();
  const db = drizzle(client, { schema: schemaWithAuth });

  // Create tables once
  await createBasicTables(db);
  await createAdminUsersTable(db);

  // Helper to reset tables between tests
  async function resetDb() {
    await db.execute(
      sql`TRUNCATE TABLE posts, users, admin_users RESTART IDENTITY CASCADE`,
    );
  }

  // Helper to create handler with auth
  function createAuthHandler(extraOptions = {}) {
    return createCmsHandler({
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
      ...extraOptions,
    });
  }

  await t.step('redirects unauthenticated to login', async () => {
    await resetDb();
    const handler = createAuthHandler();

    const request = new Request('http://localhost/admin');
    const response = await handler(request);

    assertEquals(response.status, 302);
    assertEquals(response.headers.get('Location'), '/admin/login');
  });

  await t.step('login page renders', async () => {
    const handler = createAuthHandler();

    const request = new Request('http://localhost/admin/login');
    const response = await handler(request);

    assertEquals(response.status, 200);
    assertEquals(
      response.headers.get('Content-Type'),
      'text/html; charset=utf-8',
    );
    // The login page embeds a per-request CSRF token; a cached copy would
    // serve stale tokens (and break login) from any intermediary cache.
    assertEquals(response.headers.get('Cache-Control'), 'no-store, max-age=0');

    const html = await response.text();
    assertStringIncludes(html, 'form');
    assertStringIncludes(html, 'identity');
    assertStringIncludes(html, 'password');
    assertStringIncludes(html, '__cms_csrf');
  });

  await t.step('successful login with correct credentials', async () => {
    await resetDb();

    const passwordHash = await hashPassword('admin123');
    await db.insert(adminUsers).values({
      email: 'admin@example.com',
      passwordHash,
      role: 'admin',
    });

    const handler = createAuthHandler();

    // Get CSRF token from login page
    const loginPageReq = new Request('http://localhost/admin/login');
    const loginPageRes = await handler(loginPageReq);
    const loginHtml = await loginPageRes.text();

    const csrfMatch = loginHtml.match(/name="__cms_csrf" value="([^"]+)"/);
    assertExists(csrfMatch, 'CSRF token should be in login page');
    const csrfToken = csrfMatch[1]!;

    // Submit login
    const formData = createFormData({
      identity: 'admin@example.com',
      password: 'admin123',
      __cms_csrf: csrfToken,
    });

    const loginReq = new Request('http://localhost/admin/login', {
      method: 'POST',
      body: formData,
    });
    const loginRes = await handler(loginReq);

    assertEquals(loginRes.status, 302);
    assertEquals(loginRes.headers.get('Location'), '/admin');

    const setCookie = loginRes.headers.get('Set-Cookie');
    assertExists(setCookie, 'Set-Cookie header should be present');
    assertStringIncludes(setCookie, 'cms_token=');
    assertStringIncludes(setCookie, 'HttpOnly');
    // Auth cookie defaults to SameSite=Lax for CSRF posture.
    assertStringIncludes(setCookie, 'SameSite=Lax');
  });

  await t.step('login honors configured auth.sameSite=Strict', async () => {
    await resetDb();

    const passwordHash = await hashPassword('admin123');
    await db.insert(adminUsers).values({
      email: 'admin@example.com',
      passwordHash,
      role: 'admin',
    });

    const handler = createAuthHandler({
      auth: {
        secret: AUTH_SECRET,
        sameSite: 'Strict',
        provider: new PasswordProvider({
          db,
          usersTable: adminUsers,
          identityColumn: 'email',
          passwordColumn: 'passwordHash',
          roleColumn: 'role',
        }),
      },
    });

    // Get CSRF token from login page
    const loginPageRes = await handler(
      new Request('http://localhost/admin/login'),
    );
    const loginHtml = await loginPageRes.text();
    const csrfMatch = loginHtml.match(/name="__cms_csrf" value="([^"]+)"/);
    assertExists(csrfMatch, 'CSRF token should be in login page');

    const formData = createFormData({
      identity: 'admin@example.com',
      password: 'admin123',
      __cms_csrf: csrfMatch[1]!,
    });

    const loginRes = await handler(
      new Request('http://localhost/admin/login', {
        method: 'POST',
        body: formData,
      }),
    );

    assertEquals(loginRes.status, 302);
    const setCookie = loginRes.headers.get('Set-Cookie');
    assertExists(setCookie, 'Set-Cookie header should be present');
    assertStringIncludes(setCookie, 'SameSite=Strict');
  });

  await t.step('rejects invalid password', async () => {
    await resetDb();

    const passwordHash = await hashPassword('correct-password');
    await db.insert(adminUsers).values({
      email: 'admin@example.com',
      passwordHash,
      role: 'admin',
    });

    const handler = createAuthHandler();

    // Get CSRF token
    const loginPageRes = await handler(
      new Request('http://localhost/admin/login'),
    );
    const loginHtml = await loginPageRes.text();
    const csrfMatch = loginHtml.match(/name="__cms_csrf" value="([^"]+)"/);
    const csrfToken = csrfMatch![1]!;

    // Submit with wrong password
    const formData = createFormData({
      identity: 'admin@example.com',
      password: 'wrong-password',
      __cms_csrf: csrfToken,
    });

    const loginReq = new Request('http://localhost/admin/login', {
      method: 'POST',
      body: formData,
    });
    const loginRes = await handler(loginReq);

    assertEquals(loginRes.status, 401);
    const html = await loginRes.text();
    assertStringIncludes(html, 'Invalid email or password');
  });

  await t.step('rejects unknown user', async () => {
    await resetDb();
    const handler = createAuthHandler();

    const loginPageRes = await handler(
      new Request('http://localhost/admin/login'),
    );
    const loginHtml = await loginPageRes.text();
    const csrfMatch = loginHtml.match(/name="__cms_csrf" value="([^"]+)"/);
    const csrfToken = csrfMatch![1]!;

    const loginRes = await handler(
      new Request('http://localhost/admin/login', {
        method: 'POST',
        body: createFormData({
          identity: 'nobody@example.com',
          password: 'whatever',
          __cms_csrf: csrfToken,
        }),
      }),
    );

    assertEquals(loginRes.status, 401);
    const html = await loginRes.text();
    assertStringIncludes(html, 'Invalid email or password');
  });

  await t.step(
    'rejects an identity the database cannot query as invalid credentials',
    async () => {
      await resetDb();
      const errors: Error[] = [];
      const handler = createAuthHandler({
        onError: (error: Error) => errors.push(error),
      });

      const loginPageRes = await handler(
        new Request('http://localhost/admin/login'),
      );
      const loginHtml = await loginPageRes.text();
      const csrfMatch = loginHtml.match(/name="__cms_csrf" value="([^"]+)"/);
      const csrfToken = csrfMatch![1]!;

      const loginRes = await handler(
        new Request('http://localhost/admin/login', {
          method: 'POST',
          body: createFormData({
            identity: 'admin@example.com\0',
            password: 'admin123',
            __cms_csrf: csrfToken,
          }),
        }),
      );

      assertEquals(loginRes.status, 401);
      const html = await loginRes.text();
      assertStringIncludes(html, 'Invalid email or password');
      assertEquals(errors.length, 0);
    },
  );

  await t.step('treats a file sent as the identity as missing', async () => {
    await resetDb();
    const errors: Error[] = [];
    const handler = createAuthHandler({
      onError: (error: Error) => errors.push(error),
    });

    const loginPageRes = await handler(
      new Request('http://localhost/admin/login'),
    );
    const loginHtml = await loginPageRes.text();
    const csrfMatch = loginHtml.match(/name="__cms_csrf" value="([^"]+)"/);
    const csrfToken = csrfMatch![1]!;

    const body = new FormData();
    body.append('identity', new File(['admin@example.com'], 'identity.txt'));
    body.append('password', 'admin123');
    body.append('__cms_csrf', csrfToken);

    const loginRes = await handler(
      new Request('http://localhost/admin/login', { method: 'POST', body }),
    );

    assertEquals(loginRes.status, 400);
    const html = await loginRes.text();
    assertStringIncludes(html, 'Please enter your email and password.');
    assertEquals(errors.length, 0);
  });

  // Provider whose users table was never created, so every lookup fails
  function createFailingAuthHandler(errors: Error[]) {
    return createAuthHandler({
      auth: {
        secret: AUTH_SECRET,
        provider: new PasswordProvider({
          db,
          usersTable: pgTable('missing_admin_users', {
            id: serial('id').primaryKey(),
            email: varchar('email', { length: 255 }).notNull(),
            passwordHash: text('password_hash').notNull(),
          }),
        }),
      },
      onError: (error: Error) => errors.push(error),
    });
  }

  await t.step(
    'login reports database errors via onError, not as invalid credentials',
    async () => {
      const errors: Error[] = [];
      const handler = createFailingAuthHandler(errors);

      const loginPageRes = await handler(
        new Request('http://localhost/admin/login'),
      );
      const loginHtml = await loginPageRes.text();
      const csrfMatch = loginHtml.match(/name="__cms_csrf" value="([^"]+)"/);
      const csrfToken = csrfMatch![1]!;

      const loginRes = await handler(
        new Request('http://localhost/admin/login', {
          method: 'POST',
          body: createFormData({
            identity: 'admin@example.com',
            password: 'admin123',
            __cms_csrf: csrfToken,
          }),
        }),
      );

      assertEquals(loginRes.status, 500);
      assertEquals(loginRes.headers.get('X-Frame-Options'), 'DENY');
      const html = await loginRes.text();
      assertEquals(html.includes('Invalid email or password'), false);

      assertEquals(errors.length, 1);
      assertEquals(
        errors[0]!.message,
        'PasswordProvider.authenticate: database query failed',
      );
      assertEquals(errors[0]!.cause, undefined);
      assertEquals(errors[0]!.message.includes('admin@example.com'), false);
    },
  );

  await t.step(
    'account routes report database errors via onError',
    async () => {
      const errors: Error[] = [];
      const handler = createFailingAuthHandler(errors);
      const token = await signJwt(
        createJwtPayload(1, 'admin@example.com', 'admin'),
        AUTH_SECRET,
      );

      const response = await handler(
        new Request('http://localhost/admin/account', {
          headers: { 'Cookie': `cms_token=${token}` },
        }),
      );

      assertEquals(response.status, 500);
      assertEquals(response.headers.get('X-Frame-Options'), 'DENY');
      assertEquals(await response.text(), 'Internal Server Error');

      assertEquals(errors.length, 1);
      assertEquals(
        errors[0]!.message,
        'PasswordProvider.getUser: database query failed',
      );
      assertEquals(errors[0]!.cause, undefined);
    },
  );

  await t.step('allows access with valid token', async () => {
    await resetDb();

    const passwordHash = await hashPassword('admin123');
    await db.insert(adminUsers).values({
      email: 'admin@example.com',
      passwordHash,
      role: 'admin',
    });

    const handler = createAuthHandler();

    // Login to get token
    const loginPageRes = await handler(
      new Request('http://localhost/admin/login'),
    );
    const loginHtml = await loginPageRes.text();
    const csrfMatch = loginHtml.match(/name="__cms_csrf" value="([^"]+)"/);
    const csrfToken = csrfMatch![1]!;

    const formData = createFormData({
      identity: 'admin@example.com',
      password: 'admin123',
      __cms_csrf: csrfToken,
    });

    const loginRes = await handler(
      new Request('http://localhost/admin/login', {
        method: 'POST',
        body: formData,
      }),
    );

    // Extract token from Set-Cookie
    const setCookie = loginRes.headers.get('Set-Cookie')!;
    const tokenMatch = setCookie.match(/cms_token=([^;]+)/);
    assertExists(tokenMatch, 'Token should be in Set-Cookie');
    const token = tokenMatch[1];

    // Access dashboard with token
    const dashboardReq = new Request('http://localhost/admin', {
      headers: { 'Cookie': `cms_token=${token}` },
    });
    const dashboardRes = await handler(dashboardReq);

    assertEquals(dashboardRes.status, 200);
    // Authenticated admin screens must never be stored by any cache.
    assertEquals(
      dashboardRes.headers.get('Cache-Control'),
      'no-store, max-age=0',
    );
    const html = await dashboardRes.text();
    assertStringIncludes(html, 'users');
  });

  await t.step(
    'redirects logged-in user from login page to dashboard',
    async () => {
      await resetDb();

      const passwordHash = await hashPassword('admin123');
      await db.insert(adminUsers).values({
        email: 'admin@example.com',
        passwordHash,
        role: 'admin',
      });

      const handler = createAuthHandler();

      // Login to get token
      const loginPageRes = await handler(
        new Request('http://localhost/admin/login'),
      );
      const loginHtml = await loginPageRes.text();
      const csrfMatch = loginHtml.match(/name="__cms_csrf" value="([^"]+)"/);
      const csrfToken = csrfMatch![1]!;

      const formData = createFormData({
        identity: 'admin@example.com',
        password: 'admin123',
        __cms_csrf: csrfToken,
      });

      const loginRes = await handler(
        new Request('http://localhost/admin/login', {
          method: 'POST',
          body: formData,
        }),
      );

      // Extract token from Set-Cookie
      const setCookie = loginRes.headers.get('Set-Cookie')!;
      const tokenMatch = setCookie.match(/cms_token=([^;]+)/);
      assertExists(tokenMatch, 'Token should be in Set-Cookie');
      const token = tokenMatch[1];

      // Visit login page while already authenticated
      const loginWhileAuthReq = new Request('http://localhost/admin/login', {
        headers: { 'Cookie': `cms_token=${token}` },
      });
      const loginWhileAuthRes = await handler(loginWhileAuthReq);

      // Should redirect to dashboard, not show login form
      assertEquals(loginWhileAuthRes.status, 302);
      assertEquals(loginWhileAuthRes.headers.get('Location'), '/admin');
    },
  );

  // Cleanup
  await client.close();
});
