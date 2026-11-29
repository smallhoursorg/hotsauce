// Tests for site rendering helpers

import { assertEquals } from '@std/assert';
import { navLinks } from './render.ts';

Deno.test('navLinks: renders a link per page', () => {
  const result = navLinks([
    { slug: 'home', title: 'Home' },
    { slug: 'about-us', title: 'About & Contact' },
  ]);

  assertEquals(
    result,
    '<a href="/home">Home</a><a href="/about-us">About &amp; Contact</a>',
  );
});

Deno.test('navLinks: slug cannot break out of the href attribute', () => {
  const result = navLinks([
    { slug: 'x"><script>alert(1)</script>', title: 'Evil' },
  ]);

  assertEquals(
    result,
    '<a href="/x%22%3E%3Cscript%3Ealert(1)%3C%2Fscript%3E">Evil</a>',
  );
});
