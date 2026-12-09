import test from 'node:test';
import assert from 'node:assert/strict';
import { createStirlingCrawler, STIRLING_ENDPOINT, STIRLING_LGA_CENTROID } from '../src/crawlers/stirling-crawler.js';
import { sanitizeActivity } from '../src/sanitizer.js';
import { resolveActivityVenueAndCoordinates } from '../src/venue-resolver.js';
import { getSuburbByPostcodeOrName } from '../public/shared/perth-suburbs.js';

const TEST_NOW = new Date('2026-11-01T08:00:00+08:00');

test('Seam 3: Stirling Crawler parses Kendo UI event response and formats listings conforming to canonical schema', async () => {
  const mockFetch = async () => ({
    ok: true,
    async json() {
      return {
        Total: 1,
        Data: [
          {
            NodeGUID: 'guid-123',
            ArticleTitle: 'Scarborough Community Beach Volleyball',
            ArticleCategories: 'Volleyball',
            ArticleAddressTitle: 'Scarborough Beach, WA',
            ArticleTeaser: 'Weekly community beach volleyball at Scarborough Beach amphitheatre.',
            Latitude: -31.8942,
            Longitude: 115.7571,
            Cost: 'Free',
            EventDisplayDate: '2026-11-20T17:00:00+08:00',
            PageUrl: '/events/beach-volleyball'
          }
        ]
      };
    }
  });

  const crawler = createStirlingCrawler({ fetchFn: mockFetch, pageDelayMs: 0, now: TEST_NOW });
  assert.equal(crawler.group, 'councils');
  assert.deepEqual(crawler.fallbackCentroid, STIRLING_LGA_CENTROID);

  const listings = await crawler.fetchListings();

  assert.equal(listings.length, 1);
  const raw = listings[0];
  assert.equal(raw.source, 'stirling');
  assert.equal(raw.source_id, 'guid-123');
  assert.equal(raw.title, 'Scarborough Community Beach Volleyball');
  assert.equal(raw.region_id, 'perth');
  assert.equal(raw.category, 'sports');
  assert.equal(raw.subcategory, 'volleyball');
  assert.equal(raw.venue_name, 'Scarborough Beach, WA');
  assert.equal(raw.coordinates.lat, -31.8942);
  assert.equal(raw.coordinates.lng, 115.7571);
  assert.equal(raw.cost_description, 'Free');
  assert.equal(raw.source_url, 'https://www.stirling.wa.gov.au/events/beach-volleyball');
  assert.equal(raw.organizer.name, 'City of Stirling');

  // Verify that the emitted listing sanitizes cleanly into canonical ActivityDocument
  const sanitized = sanitizeActivity(raw);
  assert.equal(sanitized.id, 'stirling_guid-123');
  assert.equal(sanitized.region_id, 'perth');
  assert.equal(sanitized.category, 'sports');
  assert.equal(sanitized.subcategory, 'volleyball');
  assert.equal(sanitized.organizer.id, 'org_city_of_stirling');
  assert.equal(sanitized.organizer.name, 'City of Stirling');
  assert.ok(sanitized.venue.id.startsWith('venue_'));
  assert.equal(sanitized.venue.coordinates.lat, -31.8942);
  assert.equal(sanitized.venue.coordinates.lng, 115.7571);
  assert.equal(sanitized.schedule.start_date, '2026-11-20');
  assert.equal(sanitized.schedule.start_time, '17:00');
  assert.equal(sanitized.cost.is_free, true);
  assert.equal(sanitized.cost.display_price, 'Free');
});

test('Seam 3: Stirling Crawler maps non-sports categories, omits hardcoded Scarborough fallback coords, and prefers explicit organizer', async () => {
  const mockFetch = async () => ({
    ok: true,
    async json() {
      return {
        Total: 2,
        Data: [
          {
            NodeGUID: 'guid-arts-1',
            ArticleTitle: 'Mount Lawley Watercolour Workshop',
            ArticleCategories: 'Arts & Culture',
            ArticleAddressTitle: 'Inglewood Community Hall',
            OrganizerName: 'Stirling Arts Collective',
            Cost: '$20',
            EventDisplayDate: '2026-11-22T10:00:00+08:00',
            PageUrl: '/events/watercolour'
          },
          {
            NodeGUID: 'guid-family-1',
            ArticleTitle: 'Rhyme Time for Toddlers',
            ArticleCategories: 'Kids & Family',
            ArticleAddressTitle: 'Stirling Civic Library',
            Cost: 'Free',
            EventDisplayDate: '2026-11-24T09:30:00+08:00',
            PageUrl: '/events/rhyme-time'
          }
        ]
      };
    }
  });

  const crawler = createStirlingCrawler({ fetchFn: mockFetch, pageDelayMs: 0, now: TEST_NOW });
  const listings = await crawler.fetchListings();

  assert.equal(listings.length, 2);

  // First item: Arts & Culture -> 'arts', explicit organizer preferred, no hardcoded Scarborough coords
  assert.equal(listings[0].category, 'arts');
  assert.equal(listings[0].organizer.name, 'Stirling Arts Collective');
  assert.equal(listings[0].coordinates, undefined);
  assert.notEqual(listings[0].address, 'Scarborough WA');

  // Shared venue resolver falls back to Stirling LGA centroid when suburb isn't matched
  const resolved = resolveActivityVenueAndCoordinates(listings[1], {
    venuesCatalog: [],
    organizersCatalog: [],
    fallbackCentroid: crawler.fallbackCentroid
  });
  assert.equal(resolved.outOfArea, false);
  const stirlingSuburb = getSuburbByPostcodeOrName('Stirling');
  assert.deepEqual(resolved.coordinates, { lat: stirlingSuburb.lat, lng: stirlingSuburb.lng });

  // Second item: Kids & Family -> 'family', fallback Organizer is City of Stirling
  assert.equal(listings[1].category, 'family');
  assert.equal(listings[1].organizer.name, 'City of Stirling');
});

test('Seam 3: Stirling Crawler does not fabricate crawl execution timestamp when EventDisplayDate is missing or human-readable', async () => {
  const mockFetch = async () => ({
    ok: true,
    async json() {
      return {
        Total: 2,
        Data: [
          {
            NodeGUID: 'guid-no-date',
            ArticleTitle: 'Scarborough Seniors Club',
            ArticleCategories: 'Seniors',
            ArticleAddressTitle: 'Scarborough Community Hub',
            Latitude: -31.8942,
            Longitude: 115.7571,
            Cost: 'Free',
            PageUrl: '/events/seniors-club'
          },
          {
            NodeGUID: 'guid-human-date',
            ArticleTitle: 'Stirling Farmers Market',
            ArticleCategories: 'Food & Markets',
            ArticleAddressTitle: 'Stirling Farmers Market',
            Latitude: -31.8847,
            Longitude: 115.8079,
            Cost: 'Free',
            EventDisplayDate: 'Sunday 15 November 2026, 7:30am - 11:30am',
            PageUrl: '/events/farmers-market'
          }
        ]
      };
    }
  });

  const crawler = createStirlingCrawler({ fetchFn: mockFetch, pageDelayMs: 0, now: TEST_NOW });
  const listings = await crawler.fetchListings();

  assert.equal(listings.length, 2);

  // 1. Missing EventDisplayDate must not stamp new Date().toISOString()
  assert.equal(listings[0].start_time, null);
  const sanitizedNoDate = sanitizeActivity(listings[0]);
  assert.equal(sanitizedNoDate.schedule.start_date, null);
  assert.equal(sanitizedNoDate.schedule.start_time, null);
  assert.equal(sanitizedNoDate.schedule.day_of_week, null);
  assert.equal(sanitizedNoDate.category, 'community');

  // 2. Human-readable EventDisplayDate parses into structured date and time range
  const sanitizedHuman = sanitizeActivity(listings[1]);
  assert.equal(sanitizedHuman.schedule.start_date, '2026-11-15');
  assert.equal(sanitizedHuman.schedule.start_time, '07:30');
  assert.equal(sanitizedHuman.schedule.end_time, '11:30');
  assert.equal(sanitizedHuman.schedule.day_of_week, 0);
  assert.equal(sanitizedHuman.category, 'food');
});

test('Seam 3: Stirling Crawler throws descriptive error on HTTP failure', async () => {
  const mockFailingFetch = async () => ({
    ok: false,
    status: 500,
    statusText: 'Internal Server Error'
  });

  const crawler = createStirlingCrawler({ fetchFn: mockFailingFetch, pageDelayMs: 0, now: TEST_NOW });
  await assert.rejects(
    () => crawler.fetchListings(),
    /Stirling API responded with HTTP 500: Internal Server Error/
  );
});

test('Seam 3: Stirling Crawler posts to /ksearch/eventresult with lowercase events searchindex', async () => {
  assert.equal(STIRLING_ENDPOINT, 'https://www.stirling.wa.gov.au/ksearch/eventresult');

  const requests = [];
  const mockFetch = async (url, init) => {
    requests.push({ url, init });
    return {
      ok: true,
      async json() {
        return { Total: 0, Data: [] };
      }
    };
  };

  const crawler = createStirlingCrawler({ fetchFn: mockFetch, pageDelayMs: 0, now: TEST_NOW });
  await crawler.fetchListings();

  assert.equal(requests.length, 1);
  assert.equal(requests[0].url, 'https://www.stirling.wa.gov.au/ksearch/eventresult');
  assert.equal(requests[0].init.method, 'POST');
  const searchParam = JSON.parse(requests[0].init.headers.SearchParam);
  const indexParam = searchParam.find(p => p.key === 'searchindexes');
  assert.deepEqual(indexParam, { key: 'searchindexes', values: ['events'], or: 'true', operator: 'eq' });
  const excludedParam = searchParam.find(p => p.key === 'ExcludedContentItemIDs');
  assert.deepEqual(excludedParam, { key: 'ExcludedContentItemIDs', values: ['21349'], or: 'true', operator: 'eq' });
  const searchFilter = JSON.parse(requests[0].init.headers.SearchFilter);
  assert.deepEqual(searchFilter, [
    { key: 'Sort', or: false, operator: '', datainput: 'dropdownlist', values: ['EventPossibleStart ASC'] }
  ]);
});

test('Seam 3: Stirling Crawler parses modern /ksearch/eventresult payload end-to-end with venue suburb, cost, and schedule', async () => {
  const now = new Date('2026-12-08T08:00:00+08:00');
  const mockFetch = async () => ({
    ok: true,
    async json() {
      return {
        Total: 4,
        Data: [
          {
            ArticleReleaseDate: '2026-12-11T00:00:00',
            ArticleReleaseDateString: 'Fridays fortnightly 9.30am - 10.00am, commencing 13 November',
            ArticleReleaseTimeString: '',
            ArticleTeaser: '/getContentAsset/abc/auslan.webp?language=en',
            Categories: ['Children', 'Library'],
            Suburbs: ['Tuart Hill'],
            EventLocationTitle: 'Stirling Libraries - Osborne',
            EventCost: 'Free',
            EventFree: true,
            ArticleTitle: 'Auslan Storytime - Stirling Libraries - Osborne - Term 4',
            ArticleSummary: 'Join us for Auslan Storytime.',
            PageUrl: '/attractions-and-recreation/arts-and-events/events-calendar/auslan-storytime-stirling-libraries-osborne-term-4'
          },
          {
            ArticleReleaseDate: '2026-12-04T00:00:00',
            ArticleReleaseDateString: 'Friday 27 November – Sunday 27 December, 7.00pm – 10.00pm',
            ArticleReleaseTimeString: '',
            Categories: ['Families', 'Christmas'],
            Suburbs: [],
            EventLocationTitle: 'Various locations',
            EventCost: 'Free',
            EventFree: true,
            ArticleTitle: 'City of Stirling Christmas Lights 2026',
            ArticleSummary: 'Explore the Stirling Christmas Lights.',
            PageUrl: '/attractions-and-recreation/arts-and-events/events-calendar/city-of-stirling-christmas-lights-2026'
          },
          {
            ArticleReleaseDate: '2026-12-12T00:00:00',
            ArticleReleaseDateString: '12 December 2026',
            ArticleReleaseTimeString: '11.00AM - 2.00PM',
            Categories: ['Arts and culture'],
            Suburbs: ['Scarborough'],
            EventLocationTitle: 'Stirling Leisure – Scarborough Community Centre',
            EventCost: '65',
            EventFree: false,
            ArticleTitle: 'Repeated Portraits Workshop',
            ArticleSummary: 'Hands-on portrait painting.',
            PageUrl: '/attractions-and-recreation/arts-and-events/events-calendar/repeated-portraits-workshop'
          },
          {
            ArticleReleaseDate: '2026-12-03T00:00:00',
            ArticleReleaseDateString: '3 December 2026',
            ArticleReleaseTimeString: '10.00AM - 2.00PM',
            Categories: ['Community'],
            Suburbs: ['Balga'],
            EventLocationTitle: 'Balga Community Centre',
            EventCost: 'Free',
            EventFree: true,
            ArticleTitle: 'Balga Community Action Day',
            ArticleSummary: 'Past community action day.',
            PageUrl: '/attractions-and-recreation/arts-and-events/events-calendar/balga-community-action-day'
          }
        ]
      };
    }
  });

  const crawler = createStirlingCrawler({ fetchFn: mockFetch, pageDelayMs: 0, now });
  const listings = await crawler.fetchListings();

  assert.equal(listings.length, 3);
  assert.equal(listings.some(l => l.title === 'Balga Community Action Day'), false);

  const auslan = listings[0];
  assert.equal(auslan.source_id, 'auslan_storytime_stirling_libraries_osborne_term_4');
  assert.equal(auslan.venue_name, 'Stirling Libraries - Osborne');
  assert.equal(auslan.suburb, 'Tuart Hill');
  assert.equal(auslan.address, 'Stirling Libraries - Osborne, Tuart Hill');
  assert.equal(auslan.cost_description, 'Free');
  assert.equal(auslan.is_free, true);
  assert.equal(auslan.category, 'family');

  // Verify resolveActivityVenueAndCoordinates resolves Suburbs: ['Tuart Hill'] rather than LGA centroid
  const tuartHillSuburb = getSuburbByPostcodeOrName('Tuart Hill');
  const resolved = resolveActivityVenueAndCoordinates(auslan, {
    venuesCatalog: [],
    organizersCatalog: [],
    fallbackCentroid: crawler.fallbackCentroid
  });
  assert.equal(resolved.outOfArea, false);
  assert.deepEqual(resolved.coordinates, { lat: tuartHillSuburb.lat, lng: tuartHillSuburb.lng });

  const sanitizedAuslan = sanitizeActivity({
    ...auslan,
    coordinates: resolved.coordinates
  });
  assert.equal(sanitizedAuslan.id, 'stirling_auslan_storytime_stirling_libraries_osborne_term_4');
  assert.equal(sanitizedAuslan.schedule.start_date, '2026-12-11');
  assert.equal(sanitizedAuslan.schedule.start_time, '09:30');
  assert.equal(sanitizedAuslan.schedule.end_time, '10:00');
  assert.equal(sanitizedAuslan.schedule.recurrence, 'none');

  const lights = sanitizeActivity({
    ...listings[1],
    coordinates: STIRLING_LGA_CENTROID
  });
  assert.equal(lights.schedule.start_date, '2026-11-27');
  assert.equal(lights.schedule.end_date, '2026-12-27');
  assert.equal(lights.schedule.start_time, '19:00');
  assert.equal(lights.schedule.end_time, '22:00');

  const portraits = sanitizeActivity({
    ...listings[2],
    coordinates: STIRLING_LGA_CENTROID
  });
  assert.equal(portraits.category, 'arts');
  assert.equal(portraits.cost.display_price, '$65');
  assert.equal(portraits.cost.is_free, false);
  assert.equal(portraits.schedule.start_date, '2026-12-12');
  assert.equal(portraits.schedule.start_time, '11:00');
  assert.equal(portraits.schedule.end_time, '14:00');
});


