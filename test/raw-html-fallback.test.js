import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  fetchRawHtmlFallback,
  htmlToReadableText,
  isRawHttpFallbackEligibleError
} from '../src/raw-html-fallback.js';

describe('raw-html-fallback', () => {
  describe('htmlToReadableText', () => {
    it('strips script, style, noscript, svg, and comments while preserving [text](href) links', () => {
      const html = `
        <!doctype html>
        <html>
          <head>
            <title>Club Events</title>
            <style>.hidden { display: none; }</style>
            <script>window.__DATA__ = { secret: true };</script>
          </head>
          <body>
            <!-- navigation comment -->
            <noscript>Please enable JavaScript</noscript>
            <svg viewBox="0 0 10 10"><path d="M0 0h10v10H0z"/><text>SVG Label</text></svg>
            <h1>Perth Social Club</h1>
            <p>Join our <a href="/events/badminton">Social Badminton</a> on Tuesdays.</p>
            <p>Visit <a href="https://example.com/register?id=42">Register &amp; Pay</a> or <a href="#top">Back to top</a> or <a href="javascript:void(0)">Ignore JS</a>.</p>
          </body>
        </html>
      `;

      const text = htmlToReadableText(html, 'https://club.org.au/about');

      assert.doesNotMatch(text, /window\.__DATA__/);
      assert.doesNotMatch(text, /\.hidden/);
      assert.doesNotMatch(text, /Please enable JavaScript/);
      assert.doesNotMatch(text, /SVG Label/);
      assert.doesNotMatch(text, /navigation comment/);
      assert.match(text, /Perth Social Club/);
      assert.match(text, /\[Social Badminton\]\(https:\/\/club\.org\.au\/events\/badminton\)/);
      assert.match(text, /\[Register & Pay\]\(https:\/\/example\.com\/register\?id=42\)/);
      assert.match(text, /Back to top/);
      assert.doesNotMatch(text, /\[Back to top\]/);
      assert.match(text, /Ignore JS/);
      assert.doesNotMatch(text, /javascript:void/);
    });

    it('keeps relative hrefs when baseUrl is omitted and handles empty input', () => {
      assert.equal(htmlToReadableText(''), '');
      assert.equal(htmlToReadableText(null), '');
      const text = htmlToReadableText('<p>See <a href="/timetable">Timetable</a></p>');
      assert.equal(text, 'See [Timetable](/timetable)');
    });
  });

  describe('isRawHttpFallbackEligibleError', () => {
    it('accepts RENDER_FAILED, chrome-error, TimeoutError, and HTTP 408/504 for HTML URLs', () => {
      assert.equal(
        isRawHttpFallbackEligibleError(new Error('Firecrawl /v2/scrape failed: RENDER_FAILED: chrome-error://chromewebdata/'), 'https://club.org.au/events'),
        true
      );
      const codeErr = new Error('the page did not finish loading in time');
      codeErr.code = 'RENDER_FAILED';
      assert.equal(isRawHttpFallbackEligibleError(codeErr, 'https://club.org.au/events'), true);

      const timeoutErr = new Error('The operation was aborted due to timeout');
      timeoutErr.name = 'TimeoutError';
      assert.equal(isRawHttpFallbackEligibleError(timeoutErr, 'https://club.org.au/events'), true);

      assert.equal(
        isRawHttpFallbackEligibleError(new Error('Firecrawl /v2/scrape HTTP 504: Gateway Timeout'), 'https://club.org.au/events'),
        true
      );
    });

    it('rejects .pdf URLs, hard DNS/connection-refused errors, and local sidecar unavailability', () => {
      assert.equal(
        isRawHttpFallbackEligibleError(new Error('Firecrawl /v2/scrape failed: RENDER_FAILED'), 'https://council.wa.gov.au/timetable.pdf'),
        false
      );
      assert.equal(
        isRawHttpFallbackEligibleError(new Error('Firecrawl /v2/scrape HTTP 502: {"success":false,"code":"RENDER_FAILED","error":"net::ERR_NAME_NOT_RESOLVED"}'), 'https://dead.org.au/'),
        false
      );
      assert.equal(
        isRawHttpFallbackEligibleError(new Error('Firecrawl /v2/scrape HTTP 502: {"success":false,"code":"RENDER_FAILED","error":"net::ERR_CONNECTION_REFUSED"}'), 'https://refused.org.au/'),
        false
      );
      const econnErr = new Error('connect ECONNREFUSED 127.0.0.1:3002');
      econnErr.code = 'ECONNREFUSED';
      assert.equal(isRawHttpFallbackEligibleError(econnErr, 'https://club.org.au/'), false);
      assert.equal(isRawHttpFallbackEligibleError(new Error('fetch failed'), 'https://club.org.au/'), false);
      assert.equal(
        isRawHttpFallbackEligibleError(new Error('Firecrawl /v2/scrape HTTP 502: {"success":false,"code":"RENDER_FAILED","error":"net::ERR_SOCKS_CONNECTION_FAILED"}'), 'https://socks.org.au/'),
        false
      );
    });
  });

  describe('fetchRawHtmlFallback', () => {
    it('fetches HTML via injectable fetchFn and converts to readable text', async () => {
      const seen = [];
      const fetchFn = async (url, init) => {
        seen.push({ url, init });
        return {
          ok: true,
          status: 200,
          url: 'https://club.org.au/whats-on',
          headers: new Headers({ 'content-type': 'text/html; charset=utf-8' }),
          async text() {
            return '<html><body><script>bad()</script><a href="/join">Join Now</a></body></html>';
          }
        };
      };

      const res = await fetchRawHtmlFallback('https://club.org.au/', { fetchFn, timeoutMs: 5000 });
      assert.equal(seen.length, 1);
      assert.equal(seen[0].url, 'https://club.org.au/');
      assert.equal(seen[0].init.method, 'GET');
      assert.equal(res.url, 'https://club.org.au/whats-on');
      assert.equal(res.fromRawHttpFallback, true);
      assert.deepEqual(res.links, []);
      assert.equal(res.markdown, '[Join Now](https://club.org.au/join)');
    });

    it('rejects non-200 responses and application/pdf content-types', async () => {
      await assert.rejects(
        () => fetchRawHtmlFallback('https://club.org.au/', {
          fetchFn: async () => ({ ok: false, status: 403, headers: new Headers() })
        }),
        /HTTP 403/
      );

      await assert.rejects(
        () => fetchRawHtmlFallback('https://club.org.au/doc', {
          fetchFn: async () => ({
            ok: true,
            status: 200,
            headers: new Headers({ 'content-type': 'application/pdf' }),
            async text() { return '%PDF-1.4'; }
          })
        }),
        /non-HTML|application\/pdf/i
      );
    });
  });
});
