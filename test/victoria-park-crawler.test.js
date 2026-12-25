import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createVictoriaParkCrawler,
  VICTORIA_PARK_CONFIG,
  VICTORIA_PARK_LGA_CENTROID
} from '../src/crawlers/victoria-park-crawler.js';
import { createVenueResolver } from '../src/venue-resolver.js';
import { getDefaultCrawlers } from '../src/crawler-runner.js';

const TEST_NOW = new Date('2026-11-20T08:00:00+08:00');

const VICTORIA_PARK_FIXTURE_HTML = `<!DOCTYPE html><html><body>
  <form method="post" action="/events/" id="aspnetForm">
    <input type="hidden" name="__VIEWSTATE" value="VP_VS_1" />
    <a href="/events/purple-road-community-artwork-display/101">
      <div id="ctl00_ContentPlaceHolder1_Events_usercontrol_RadListViewList_ctrl0_divItem" class="ab-offset">
        <article class="list-text">
          <h2 id="ctl00_ContentPlaceHolder1_Events_usercontrol_RadListViewList_ctrl0_eventTitle" class="h4">Purple Road Community Artwork Display</h2>
          <p><span class="far fa-calendar-alt" aria-hidden="true"></span> <strong>SUN 01 NOV 2026 - MON 30 NOV 2026 12:00 AM</strong></p>
          <hr class="hr-primary" />
          <p class="events-detail-location"><span class="default-label">Location:</span> Town of Victoria Park Library</p>
          <p class="events-detail-type"><span class="default-label">Type: </span>Arts</p>
          <p class="events-detail-audience"><span class="default-label">Audience: </span>All Ages</p>
          <p>Visit the Vic Park Library this November and discover the Purple Road.</p>
        </article>
      </div>
    </a>
    <a href="/events/ordinary-council-meeting/102">
      <div id="ctl00_ContentPlaceHolder1_Events_usercontrol_RadListViewList_ctrl1_divItem" class="ab-offset">
        <article class="list-text">
          <h2 id="ctl00_ContentPlaceHolder1_Events_usercontrol_RadListViewList_ctrl1_eventTitle" class="h4">Ordinary Council Meeting</h2>
          <p><span class="far fa-calendar-alt" aria-hidden="true"></span> <strong>TUE 24 NOV 2026 6:30 PM</strong></p>
          <p class="events-detail-location"><span class="default-label">Location:</span> Council Chambers, Victoria Park</p>
          <p class="events-detail-type"><span class="default-label">Type: </span>Council</p>
        </article>
      </div>
    </a>
  </form>
</body></html>`;

test('Victoria Park crawler parses RadListView list-text cards, maps Type tags, filters civic noise, and resolves coords', async () => {
  const mockFetch = async () => ({
    ok: true,
    async text() {
      return VICTORIA_PARK_FIXTURE_HTML;
    }
  });

  const crawler = createVictoriaParkCrawler({ fetchFn: mockFetch, pageDelayMs: 0, detailDelayMs: 0, now: TEST_NOW });
  assert.equal(crawler.name, 'victoria_park');
  assert.equal(crawler.group, 'councils');
  assert.deepEqual(crawler.fallbackCentroid, VICTORIA_PARK_LGA_CENTROID);

  const listings = await crawler.fetchListings();
  assert.equal(listings.length, 1);

  const [artwork] = listings;
  assert.equal(artwork.source, 'victoria_park');
  assert.equal(artwork.source_id, '101');
  assert.equal(artwork.title, 'Purple Road Community Artwork Display');
  assert.equal(artwork.category, 'arts');
  assert.equal(artwork.venue_name, 'Town of Victoria Park Library');
  assert.equal(artwork.organizer.name, 'Town of Victoria Park');

  const resolver = createVenueResolver();
  const resolution = await resolver.resolveActivity(artwork, {
    fallbackCentroid: VICTORIA_PARK_LGA_CENTROID
  });
  assert.equal(resolution.status, 'resolved');
  const sanitized = resolution.activity;
  assert.equal(sanitized.id, 'victoria_park_101');
  assert.equal(sanitized.organizer.id, 'org_town_of_victoria_park');
});

function detailPage(links) {
  return `<html><body><nav><a href="https://www.victoriapark.wa.gov.au/events/">Events</a></nav><article>
    <p>Bookings essential.</p>
    ${links.map(href => `<p><a class="btn" href="${href}">Register here</a></p>`).join('')}
    <div class="contact-info"><p>Organisation: Foodbank</p></div>
  </article></body></html>`;
}

async function crawlWithDetail(detailHtml) {
  const crawler = createVictoriaParkCrawler({
    fetchFn: async url => ({ ok: true, text: async () => (url.endsWith('/101') ? detailHtml : VICTORIA_PARK_FIXTURE_HTML) }),
    pageDelayMs: 0,
    detailDelayMs: 0,
    now: TEST_NOW
  });
  const [listing] = await crawler.fetchListings();
  return listing;
}

test('Victoria Park crawler records the booking link of a complete listing card from its detail page', async () => {
  const listing = await crawlWithDetail(detailPage(['https://events.humanitix.com/crafternoon-byylgb2u?h=tBZpt21g&amp;t=1791798062249']));
  assert.equal(listing.booking_url, 'https://events.humanitix.com/crafternoon-byylgb2u', 'per-visit query parameters are dropped');
  assert.equal(listing.source_url, 'https://www.victoriapark.wa.gov.au/events/purple-road-community-artwork-display/101');
  assert.equal(listing.organizer.name, 'Town of Victoria Park', 'the council keeps the credit');

  const checkout = await crawlWithDetail(detailPage(['https://events.humanitix.com/story-play/tickets?dateId=1']));
  assert.equal(checkout.booking_url, 'https://events.humanitix.com/story-play', 'the checkout step is part of the same page');
  const eventbrite = await crawlWithDetail(detailPage(['https://www.eventbrite.com.au/e/purple-road-tickets-123?aff=council']));
  assert.equal(eventbrite.booking_url, 'https://www.eventbrite.com.au/e/purple-road-tickets-123');
  const trybooking = await crawlWithDetail(detailPage(['https://www.trybooking.com/events/landing?eid=99']));
  assert.equal(trybooking.booking_url, 'https://www.trybooking.com/events/landing?eid=99', 'an identifying query is kept');
});

test('Victoria Park crawler records no booking link unless the page has exactly one', async () => {
  const none = [
    [],
    ['https://example.org/register'],
    ['https://events.humanitix.com/host/town-of-victoria-park'],
    ['https://events.humanitix.com/a', 'https://events.humanitix.com/b']
  ];
  for (const links of none) {
    assert.equal('booking_url' in await crawlWithDetail(detailPage(links)), false, links.join(' '));
  }
  const repeated = await crawlWithDetail(detailPage(['https://events.humanitix.com/a', 'https://events.humanitix.com/a?t=1']));
  assert.equal(repeated.booking_url, 'https://events.humanitix.com/a');
});

test('getDefaultCrawlers registers victoria_park under councils group', () => {
  const defaults = getDefaultCrawlers();
  const vp = defaults.find(c => c.name === 'victoria_park');
  assert.ok(vp, 'victoria_park should be registered in getDefaultCrawlers()');
  assert.equal(vp.group, 'councils');
  assert.deepEqual(vp.fallbackCentroid, VICTORIA_PARK_LGA_CENTROID);
  assert.equal(VICTORIA_PARK_CONFIG.minExpectedListings, 1);
});
