import test from 'node:test';
import assert from 'node:assert/strict';
import { createKenticoKendoCrawler } from '../src/crawlers/kentico-kendo-adapter.js';
import { sanitizeActivity } from '../src/sanitizer.js';

const BASE_CONFIG = {
  source: 'test_council',
  label: 'Test Council',
  endpoint: 'https://example.wa.gov.au/ksearchevent/ksearchresult',
  baseUrl: 'https://example.wa.gov.au',
  searchParam: [{ key: 'classname', values: ['AWPT.Event'], or: 'true', operator: 'eq' }],
  defaultOrganizer: {
    id: 'org_test_council',
    name: 'Test Council',
    website: 'https://example.wa.gov.au'
  },
  fallbackCentroid: { lat: -31.8847, lng: 115.8079 },
  minExpectedListings: 1
};

test('Kentico/Kendo adapter paginates with injectable delay, filters noise/expired/horizon items, and preserves deterministic keys', async () => {
  const now = new Date('2026-11-01T08:00:00+08:00');
  const requests = [];
  const delays = [];

  const mockFetch = async (url, init) => {
    const body = JSON.parse(init.body);
    requests.push({ url, body, headers: init.headers });

    if (body.page === 1) {
      return {
        ok: true,
        async json() {
          return {
            Total: 6,
            Data: [
              {
                NodeGUID: 'guid-valid-1',
                ArticleTitle: 'Pottery for Beginners',
                ArticleCategories: 'Craft & Hobbies',
                ArticleAddressTitle: 'Community Arts Hub',
                ArticleTeaser: 'Hands-on pottery class.',
                Cost: '$15',
                EventDisplayDate: '2026-11-15T10:00:00+08:00',
                PageUrl: '/events/pottery'
              },
              {
                NodeGUID: 'guid-civic-notice',
                ArticleTitle: 'Ordinary Council Meeting',
                ArticleCategories: 'Council',
                EventDisplayDate: '2026-11-18T18:00:00+08:00',
                PageUrl: '/events/council-meeting'
              },
              {
                NodeGUID: 'guid-online-only',
                ArticleTitle: 'Small Business Webinar (Online Only)',
                ArticleCategories: 'Community',
                ArticleAddressTitle: 'Zoom',
                EventDisplayDate: '2026-11-20T12:00:00+08:00',
                PageUrl: '/events/webinar'
              }
            ]
          };
        }
      };
    }

    return {
      ok: true,
      async json() {
        return {
          Total: 6,
          Data: [
            {
              NodeGUID: 'guid-expired',
              ArticleTitle: 'Past Tennis Clinic',
              ArticleCategories: 'Sports',
              ArticleAddressTitle: 'Local Courts',
              EventDisplayDate: '2026-10-20T09:00:00+08:00',
              PageUrl: '/events/past-tennis'
            },
            {
              NodeGUID: 'guid-far-future',
              ArticleTitle: 'Next Year Festival',
              ArticleCategories: 'Music',
              ArticleAddressTitle: 'Civic Park',
              EventDisplayDate: '2027-03-15T10:00:00+08:00',
              PageUrl: '/events/future-fest'
            },
            {
              NodeGUID: 'guid-explicit-org',
              ArticleTitle: 'Jazz in the Park',
              ArticleCategories: 'Music & Concerts',
              ArticleAddressTitle: 'Civic Park',
              OrganizerName: 'Perth Jazz Society',
              Latitude: -31.89,
              Longitude: 115.81,
              Cost: 'Free',
              EventDisplayDate: '2026-11-25T17:00:00+08:00',
              PageUrl: '/events/jazz'
            }
          ]
        };
      }
    };
  };

  const crawler = createKenticoKendoCrawler(BASE_CONFIG, {
    fetchFn: mockFetch,
    pageSize: 3,
    pageDelayMs: 1200,
    delayFn: async (ms) => { delays.push(ms); },
    now
  });

  assert.equal(crawler.name, 'test_council');
  assert.equal(crawler.group, 'councils');
  assert.deepEqual(crawler.fallbackCentroid, { lat: -31.8847, lng: 115.8079 });

  const listings = await crawler.fetchListings();

  assert.equal(requests.length, 2);
  assert.equal(requests[0].body.skip, 0);
  assert.equal(requests[1].body.skip, 3);
  assert.deepEqual(delays, [1200]);

  // Only the 2 valid in-person, in-window activities survive adapter-level filtering
  assert.equal(listings.length, 2);

  // First item: no coords provided -> coordinates omitted (not hardcoded), fallback organizer used
  const first = listings[0];
  assert.equal(first.source, 'test_council');
  assert.equal(first.source_id, 'guid-valid-1');
  assert.equal(first.category, 'hobbies');
  assert.equal(first.coordinates, undefined);
  assert.equal(first.organizer.name, 'Test Council');

  const sanitizedFirst = sanitizeActivity({
    ...first,
    coordinates: BASE_CONFIG.fallbackCentroid
  });
  assert.equal(sanitizedFirst.id, 'test_council_guid-valid-1');
  assert.equal(sanitizedFirst.category, 'hobbies');

  // Second item: explicit organizer overrides defaultOrganizer, explicit coords preserved
  const second = listings[1];
  assert.equal(second.category, 'music');
  assert.equal(second.organizer.name, 'Perth Jazz Society');
  assert.deepEqual(second.coordinates, { lat: -31.89, lng: 115.81 });
});

test('Kentico/Kendo adapter enforces 20-page and 200-Activity safety caps', async () => {
  let calls = 0;
  const mockFetch = async () => {
    calls += 1;
    return {
      ok: true,
      async json() {
        return {
          Total: 1000,
          Data: Array.from({ length: 15 }, (_, i) => ({
            NodeGUID: `guid-${calls}-${i}`,
            ArticleTitle: `Community Sport ${calls}-${i}`,
            ArticleCategories: 'Sports',
            ArticleAddressTitle: 'Local Oval',
            EventDisplayDate: '2026-11-20T10:00:00+08:00',
            PageUrl: `/events/${calls}-${i}`
          }))
        };
      }
    };
  };

  const crawler = createKenticoKendoCrawler(BASE_CONFIG, {
    fetchFn: mockFetch,
    pageSize: 15,
    pageDelayMs: 0,
    now: new Date('2026-11-01T08:00:00+08:00')
  });

  const listings = await crawler.fetchListings();
  assert.equal(listings.length, 200);
  assert.equal(calls, 14);
});

test('Kentico/Kendo adapter supports per-council minExpectedListings=0 and continues past all-filtered pages', async () => {
  let calls = 0;
  const mockFetch = async () => {
    calls += 1;
    return {
      ok: true,
      async json() {
        return {
          Total: 2,
          Data: calls === 1
            ? [{ NodeGUID: 'g1', ArticleTitle: 'Community Workshop', ArticleCategories: 'Council Meeting', EventDisplayDate: '2026-11-15T10:00:00+08:00', PageUrl: '/e/1' }]
            : [{ NodeGUID: 'g2', ArticleTitle: 'Morning Yoga', ArticleCategories: 'Health', ArticleAddressTitle: 'Civic Park', EventDisplayDate: '2026-11-16T08:00:00+08:00', PageUrl: '/e/2' }]
        };
      }
    };
  };

  const crawler = createKenticoKendoCrawler(
    { ...BASE_CONFIG, minExpectedListings: 0 },
    { fetchFn: mockFetch, pageSize: 1, pageDelayMs: 0, now: new Date('2026-11-01T08:00:00+08:00') }
  );
  assert.equal(crawler.minExpectedListings, 0);

  const listings = await crawler.fetchListings();
  assert.equal(calls, 2);
  assert.equal(listings.length, 1);
  assert.equal(listings[0].source_id, 'g2');
  assert.equal(listings[0].category, 'health');
});

test('Kentico/Kendo adapter derives deterministic source_id from canonical URL or normalized title + start date when CMS IDs are absent', async () => {
  const now = new Date('2026-11-01T08:00:00+08:00');
  const itemA = {
    ArticleTitle: 'Archery Come & Try',
    ArticleCategories: 'Sports',
    ArticleAddressTitle: 'Civic Reserve',
    EventDisplayDate: '2026-11-18T09:00:00+08:00',
    PageUrl: '/events/archery-come-try?utm_source=feed'
  };
  const itemB = {
    ArticleTitle: 'Twilight Bowls',
    ArticleCategories: 'Sports',
    ArticleAddressTitle: 'Bowls Club',
    EventDisplayDate: '2026-11-22T17:00:00+08:00'
  };
  const itemC = {
    ArticleTitle: 'Inserted Community Walk',
    ArticleCategories: 'Community',
    ArticleAddressTitle: 'Lake Monger',
    EventDisplayDate: '2026-11-15T08:00:00+08:00'
  };

  const makeCrawler = (dataList) => createKenticoKendoCrawler(
    BASE_CONFIG,
    {
      now,
      pageDelayMs: 0,
      fetchFn: async () => ({
        ok: true,
        async json() {
          return { Total: dataList.length, Data: dataList };
        }
      })
    }
  );

  const crawl1 = await makeCrawler([itemA, itemB]).fetchListings();
  const crawl2 = await makeCrawler([itemC, itemB, itemA]).fetchListings();

  const a1 = crawl1.find(i => i.title === 'Archery Come & Try');
  const b1 = crawl1.find(i => i.title === 'Twilight Bowls');
  const a2 = crawl2.find(i => i.title === 'Archery Come & Try');
  const b2 = crawl2.find(i => i.title === 'Twilight Bowls');

  assert.equal(a1.source_id, a2.source_id);
  assert.equal(b1.source_id, b2.source_id);
  assert.notEqual(a1.source_id, b1.source_id);
  assert.ok(!/^\d+$/.test(a1.source_id));
  assert.ok(!/^\d+$/.test(b1.source_id));
});

test('Kentico/Kendo adapter emits empty cost when upstream Cost is absent instead of defaulting to Free', async () => {
  const now = new Date('2026-11-01T08:00:00+08:00');
  const crawler = createKenticoKendoCrawler(BASE_CONFIG, {
    now,
    pageDelayMs: 0,
    fetchFn: async () => ({
      ok: true,
      async json() {
        return {
          Total: 3,
          Data: [
            {
              NodeGUID: 'guid-unknown-cost',
              ArticleTitle: 'Community Tennis Social',
              ArticleCategories: 'Sports',
              ArticleAddressTitle: 'Civic Tennis Club',
              EventDisplayDate: '2026-11-18T09:00:00+08:00',
              PageUrl: '/events/tennis-social'
            },
            {
              NodeGUID: 'guid-explicit-free',
              ArticleTitle: 'Parkrun',
              ArticleCategories: 'Sports',
              ArticleAddressTitle: 'Civic Park',
              Cost: 'Free',
              EventDisplayDate: '2026-11-19T08:00:00+08:00',
              PageUrl: '/events/parkrun'
            },
            {
              NodeGUID: 'guid-explicit-paid',
              ArticleTitle: 'Pottery Workshop',
              ArticleCategories: 'Craft & Hobbies',
              ArticleAddressTitle: 'Arts Hub',
              Cost: '$25',
              EventDisplayDate: '2026-11-20T10:00:00+08:00',
              PageUrl: '/events/pottery-workshop'
            }
          ]
        };
      }
    })
  });

  const listings = await crawler.fetchListings();
  assert.equal(listings.length, 3);

  const unknown = listings.find(l => l.source_id === 'guid-unknown-cost');
  assert.equal(unknown.display_price, '');
  assert.equal(unknown.cost_description, '');
  assert.equal(unknown.is_free, false);

  const free = listings.find(l => l.source_id === 'guid-explicit-free');
  assert.equal(free.display_price, 'Free');
  assert.equal(free.is_free, true);

  const paid = listings.find(l => l.source_id === 'guid-explicit-paid');
  assert.equal(paid.display_price, '$25');
  assert.equal(paid.is_free, false);
});

test('Kentico/Kendo adapter extracts EventLocationTitle and Suburbs while keeping online-only filtering intact', async () => {
  const now = new Date('2026-11-01T08:00:00+08:00');
  const crawler = createKenticoKendoCrawler(BASE_CONFIG, {
    now,
    pageDelayMs: 0,
    fetchFn: async () => ({
      ok: true,
      async json() {
        return {
          Total: 4,
          Data: [
            {
              ArticleTitle: 'Civic Storytime',
              Categories: ['Children'],
              EventLocationTitle: 'Civic Library - North',
              Suburbs: ['Tuart Hill'],
              EventDisplayDate: '2026-11-20T09:30:00+08:00',
              PageUrl: '/events/civic-storytime'
            },
            {
              ArticleTitle: 'Coastal Craft Group',
              Categories: ['Hobbies'],
              EventLocationTitle: 'Coastal Community Hub',
              Suburbs: ['Coastal'],
              EventDisplayDate: '2026-11-21T10:00:00+08:00',
              PageUrl: '/events/coastal-craft'
            },
            {
              ArticleTitle: 'Community Cycling Rides',
              Categories: ['Community'],
              EventLocationTitle: '',
              Suburbs: ['Yokine'],
              EventDisplayDate: '2026-11-22T09:00:00+08:00',
              PageUrl: '/events/rides-yokine'
            },
            {
              ArticleTitle: 'Digital Drop-in Session',
              Categories: ['Community'],
              EventLocationTitle: 'Online',
              Suburbs: ['Yokine'],
              EventDisplayDate: '2026-11-23T14:00:00+08:00',
              PageUrl: '/events/digital-drop-in'
            }
          ]
        };
      }
    })
  });

  const listings = await crawler.fetchListings();
  assert.equal(listings.length, 3);

  const library = listings.find(l => l.source_id === 'civic_storytime');
  assert.equal(library.venue_name, 'Civic Library - North');
  assert.equal(library.venue.name, 'Civic Library - North');
  assert.equal(library.suburb, 'Tuart Hill');
  assert.equal(library.address, 'Civic Library - North, Tuart Hill');
  assert.equal(library.venue.address, 'Civic Library - North, Tuart Hill');

  const coastal = listings.find(l => l.source_id === 'coastal_craft');
  assert.equal(coastal.venue_name, 'Coastal Community Hub');
  assert.equal(coastal.suburb, 'Coastal');
  assert.equal(coastal.address, 'Coastal Community Hub');

  const yokine = listings.find(l => l.source_id === 'rides_yokine');
  assert.equal(yokine.venue_name, undefined);
  assert.equal(yokine.venue.name, undefined);
  assert.equal(yokine.suburb, 'Yokine');
  assert.equal(yokine.address, 'Yokine');
  assert.equal(yokine.venue.address, 'Yokine');
});

test('Kentico/Kendo adapter maps EventCost (string & numeric) and EventFree fields while preserving unknown-cost policy', async () => {
  const now = new Date('2026-11-01T08:00:00+08:00');
  const crawler = createKenticoKendoCrawler(BASE_CONFIG, {
    now,
    pageDelayMs: 0,
    fetchFn: async () => ({
      ok: true,
      async json() {
        return {
          Total: 8,
          Data: [
            {
              NodeGUID: 'cost-free-both',
              ArticleTitle: 'Free Concert',
              Categories: ['Music'],
              EventLocationTitle: 'Civic Park',
              EventCost: 'Free',
              EventFree: true,
              EventDisplayDate: '2026-11-20T18:00:00+08:00',
              PageUrl: '/events/cost-free-both'
            },
            {
              NodeGUID: 'cost-free-flag-only',
              ArticleTitle: 'Flag Only Free Event',
              Categories: ['Community'],
              EventLocationTitle: 'Civic Park',
              EventCost: '',
              EventFree: true,
              EventDisplayDate: '2026-11-21T18:00:00+08:00',
              PageUrl: '/events/cost-free-flag-only'
            },
            {
              NodeGUID: 'cost-bare-number',
              ArticleTitle: 'Portrait Workshop',
              Categories: ['Arts'],
              EventLocationTitle: 'Arts Hub',
              EventCost: '65',
              EventFree: false,
              EventDisplayDate: '2026-11-22T11:00:00+08:00',
              PageUrl: '/events/cost-bare-number'
            },
            {
              NodeGUID: 'cost-zero-number',
              ArticleTitle: 'Zero Cost Picnic',
              Categories: ['Community'],
              EventLocationTitle: 'Civic Park',
              EventCost: '0',
              EventFree: true,
              EventDisplayDate: '2026-11-23T11:00:00+08:00',
              PageUrl: '/events/cost-zero-number'
            },
            {
              NodeGUID: 'cost-json-number-paid',
              ArticleTitle: 'Numeric Paid Workshop',
              Categories: ['Arts'],
              EventLocationTitle: 'Arts Hub',
              EventCost: 65,
              EventFree: false,
              EventDisplayDate: '2026-11-23T14:00:00+08:00',
              PageUrl: '/events/cost-json-number-paid'
            },
            {
              NodeGUID: 'cost-json-number-zero',
              ArticleTitle: 'Numeric Zero Picnic',
              Categories: ['Community'],
              EventLocationTitle: 'Civic Park',
              EventCost: 0,
              EventFree: true,
              EventDisplayDate: '2026-11-23T16:00:00+08:00',
              PageUrl: '/events/cost-json-number-zero'
            },
            {
              NodeGUID: 'cost-partial-free-paid',
              ArticleTitle: 'Outdoor Movie Night',
              Categories: ['Families'],
              EventLocationTitle: 'Civic Reserve',
              EventCost: '$5, Children under 5 free',
              EventFree: false,
              EventDisplayDate: '2026-11-24T17:30:00+08:00',
              PageUrl: '/events/cost-partial-free-paid'
            },
            {
              NodeGUID: 'cost-absent',
              ArticleTitle: 'Unknown Cost Yoga',
              Categories: ['Health'],
              EventLocationTitle: 'Civic Park',
              EventDisplayDate: '2026-11-25T08:00:00+08:00',
              PageUrl: '/events/cost-absent'
            }
          ]
        };
      }
    })
  });

  const listings = await crawler.fetchListings();
  assert.equal(listings.length, 8);

  const byId = Object.fromEntries(listings.map(l => [l.source_id, l]));
  assert.equal(byId['cost-free-both'].display_price, 'Free');
  assert.equal(byId['cost-free-both'].is_free, true);

  assert.equal(byId['cost-free-flag-only'].display_price, 'Free');
  assert.equal(byId['cost-free-flag-only'].is_free, true);

  assert.equal(byId['cost-bare-number'].display_price, '$65');
  assert.equal(byId['cost-bare-number'].is_free, false);

  assert.equal(byId['cost-zero-number'].display_price, 'Free');
  assert.equal(byId['cost-zero-number'].is_free, true);

  assert.equal(byId['cost-json-number-paid'].display_price, '$65');
  assert.equal(byId['cost-json-number-paid'].is_free, false);

  assert.equal(byId['cost-json-number-zero'].display_price, 'Free');
  assert.equal(byId['cost-json-number-zero'].is_free, true);

  assert.equal(byId['cost-partial-free-paid'].display_price, '$5, Children under 5 free');
  assert.equal(byId['cost-partial-free-paid'].is_free, false);

  assert.equal(byId['cost-absent'].display_price, '');
  assert.equal(byId['cost-absent'].cost_description, '');
  assert.equal(byId['cost-absent'].is_free, false);
});

test('Kentico/Kendo adapter extracts structured schedules from ArticleReleaseDate, ArticleReleaseDateString, and ArticleReleaseTimeString', async () => {
  const now = new Date('2026-12-08T08:00:00+08:00');
  const crawler = createKenticoKendoCrawler(BASE_CONFIG, {
    now,
    pageDelayMs: 0,
    fetchFn: async () => ({
      ok: true,
      async json() {
        return {
          Total: 15,
          Data: [
            // 1. One-off date + ArticleReleaseTimeString (also no NodeGUID/PageUrl -> source_id uses start_date)
            {
              ArticleTitle: 'Evening Carols',
              Categories: ['Music'],
              EventLocationTitle: 'Civic Amphitheatre',
              Suburbs: ['Subiaco'],
              ArticleReleaseDate: '2026-12-13T00:00:00',
              ArticleReleaseDateString: '13 December 2026',
              ArticleReleaseTimeString: '6.30PM - 8.30PM'
            },
            // 2. Date-only with midnight ArticleReleaseDate and empty ArticleReleaseTimeString (no fake 00:00)
            {
              ArticleTitle: 'Civic Reserve Guided Ride',
              Categories: ['Community'],
              EventLocationTitle: 'Civic Reserve',
              Suburbs: ['Yokine'],
              ArticleReleaseDate: '2026-12-13T00:00:00',
              ArticleReleaseDateString: 'See event description for details',
              ArticleReleaseTimeString: '',
              PageUrl: '/events/guided-ride-details'
            },
            // 3. Non-midnight ArticleReleaseDate preserves time
            {
              ArticleTitle: 'Foreshore Social Volleyball',
              Categories: ['Sports'],
              EventLocationTitle: 'Foreshore Courts',
              ArticleReleaseDate: '2026-12-14T09:00:00',
              ArticleReleaseDateString: '14 December 2026',
              PageUrl: '/events/foreshore-volleyball'
            },
            // 4. Multi-day yearless range with past ArticleReleaseDate -> NOT expired
            {
              ArticleTitle: 'Festival Lights 2026',
              Categories: ['Families'],
              EventLocationTitle: 'Various locations',
              ArticleReleaseDate: '2026-12-04T00:00:00',
              ArticleReleaseDateString: 'Friday 27 November – Sunday 27 December, 7.00pm – 10.00pm',
              ArticleReleaseTimeString: '',
              PageUrl: '/events/festival-lights'
            },
            // 5. Year-rollover multi-day range (both yearless and explicit end year)
            {
              ArticleTitle: 'Summer Holiday Trail',
              Categories: ['Families'],
              EventLocationTitle: 'Civic Gardens',
              ArticleReleaseDate: '2026-12-22T00:00:00',
              ArticleReleaseDateString: '20 December – 10 January',
              ArticleReleaseTimeString: '8.00am - 5.00pm',
              PageUrl: '/events/summer-trail'
            },
            {
              ArticleTitle: 'New Year Holiday Trail',
              Categories: ['Families'],
              EventLocationTitle: 'Civic Gardens',
              ArticleReleaseDate: '2026-12-22T00:00:00',
              ArticleReleaseDateString: '20 December – 10 January 2027',
              ArticleReleaseTimeString: '8.00am - 5.00pm',
              PageUrl: '/events/new-year-trail'
            },
            // 6. Same-month range "20 – 27 December 2026"
            {
              ArticleTitle: 'Summer Sculpture Walk',
              Categories: ['Arts'],
              EventLocationTitle: 'Civic Park',
              ArticleReleaseDate: '2026-12-04T00:00:00',
              ArticleReleaseDateString: '20 – 27 December 2026',
              ArticleReleaseTimeString: '9.00am - 4.00pm',
              PageUrl: '/events/sculpture-walk'
            },
            // 7. Perpetual weekly with past ArticleReleaseDate and "12.00 noon" -> NOT expired
            {
              ArticleTitle: 'Saturday Farmers Market',
              Categories: ['Food & Markets'],
              EventLocationTitle: 'Civic Primary School',
              Suburbs: ['Yokine'],
              ArticleReleaseDate: '2026-12-05T00:00:00',
              ArticleReleaseDateString: 'Saturdays weekly, 8.00am - 12.00 noon',
              ArticleReleaseTimeString: '',
              PageUrl: '/events/farmers-market'
            },
            // 8. Finite weekly series with explicit start & end dates
            {
              ArticleTitle: 'Well and Wise',
              Categories: ['Health & Wellbeing'],
              EventLocationTitle: 'Civic Community Hub',
              ArticleReleaseDate: '2026-12-02T00:00:00',
              ArticleReleaseDateString: 'Every Wednesday from 12 August 2026 to 12 December 2026',
              ArticleReleaseTimeString: '11.00AM - 12.30PM',
              PageUrl: '/events/well-and-wise'
            },
            // 9. End-bounded finite weekly series ("until 16 December 2026")
            {
              ArticleTitle: 'Wednesday Social Run',
              Categories: ['Sports'],
              EventLocationTitle: 'Civic Reserve',
              ArticleReleaseDate: '2026-12-02T00:00:00',
              ArticleReleaseDateString: 'Every Wednesday until 16 December 2026',
              ArticleReleaseTimeString: '6.00PM - 7.00PM',
              PageUrl: '/events/wednesday-run'
            },
            // 10. Fortnightly non-weekly recurrence -> recurrence: 'none', uses ArticleReleaseDate
            {
              ArticleTitle: 'Fortnightly Storytime',
              Categories: ['Children'],
              EventLocationTitle: 'Civic Library',
              Suburbs: ['Tuart Hill'],
              ArticleReleaseDate: '2026-12-11T00:00:00',
              ArticleReleaseDateString: 'Fridays fortnightly 9.30am - 10.00am, commencing 13 November',
              ArticleReleaseTimeString: '',
              PageUrl: '/events/fortnightly-storytime'
            },
            // 11. Monthly non-weekly recurrence -> recurrence: 'none', uses ArticleReleaseDate
            {
              ArticleTitle: 'Monthly Co-Working',
              Categories: ['Community'],
              EventLocationTitle: 'Civic Business Hub',
              Suburbs: ['Balcatta'],
              ArticleReleaseDate: '2026-12-13T00:00:00',
              ArticleReleaseDateString: 'Second Wednesday of every month, 9.00am – 3.00pm',
              ArticleReleaseTimeString: '',
              PageUrl: '/events/coworking-monthly'
            },
            // 12. Modern record with no date/time fields preserves start_time: null
            {
              ArticleTitle: 'Undated Social Club',
              Categories: ['Community'],
              EventLocationTitle: 'Civic Hall',
              PageUrl: '/events/undated-club'
            },
            // 13. Genuinely expired one-off -> filtered out
            {
              ArticleTitle: 'Past Action Day',
              Categories: ['Community'],
              EventLocationTitle: 'Civic Reserve',
              ArticleReleaseDate: '2026-12-03T00:00:00',
              ArticleReleaseDateString: '3 December 2026',
              ArticleReleaseTimeString: '10.00AM - 2.00PM',
              PageUrl: '/events/past-action-day'
            }
          ]
        };
      }
    })
  });

  const listings = await crawler.fetchListings();
  assert.equal(listings.length, 13);
  assert.equal(listings.some(l => l.source_id === 'past_action_day'), false);

  const byId = Object.fromEntries(listings.map(l => [l.source_id, l]));
  const sanitizeWithCoords = (raw) => sanitizeActivity({
    ...raw,
    coordinates: BASE_CONFIG.fallbackCentroid
  });

  // 1. One-off date + ArticleReleaseTimeString + start_date fallback in source_id
  assert.ok(byId.evening_carols_2026_12_13, 'source_id without NodeGUID/PageUrl should include start_date');
  const carols = sanitizeWithCoords(byId.evening_carols_2026_12_13);
  assert.equal(carols.schedule.start_date, '2026-12-13');
  assert.equal(carols.schedule.start_time, '18:30');
  assert.equal(carols.schedule.end_time, '20:30');
  assert.equal(carols.schedule.recurrence, 'none');

  // 2. Date-only with midnight ArticleReleaseDate -> start_time is null (no fake 00:00)
  const ride = sanitizeWithCoords(byId.guided_ride_details);
  assert.equal(ride.schedule.start_date, '2026-12-13');
  assert.equal(ride.schedule.start_time, null);

  // 3. Non-midnight ArticleReleaseDate preserves time
  const volley = sanitizeWithCoords(byId.foreshore_volleyball);
  assert.equal(volley.schedule.start_date, '2026-12-14');
  assert.equal(volley.schedule.start_time, '09:00');

  // 4. Multi-day yearless range with past ArticleReleaseDate -> kept & parsed
  const lights = sanitizeWithCoords(byId.festival_lights);
  assert.equal(lights.schedule.start_date, '2026-11-27');
  assert.equal(lights.schedule.end_date, '2026-12-27');
  assert.equal(lights.schedule.start_time, '19:00');
  assert.equal(lights.schedule.end_time, '22:00');
  assert.equal(lights.schedule.recurrence, 'none');

  // 5. Year-rollover multi-day ranges
  const trail = sanitizeWithCoords(byId.summer_trail);
  assert.equal(trail.schedule.start_date, '2026-12-20');
  assert.equal(trail.schedule.end_date, '2027-01-10');
  assert.equal(trail.schedule.start_time, '08:00');
  assert.equal(trail.schedule.end_time, '17:00');

  const newYearTrail = sanitizeWithCoords(byId.new_year_trail);
  assert.equal(newYearTrail.schedule.start_date, '2026-12-20');
  assert.equal(newYearTrail.schedule.end_date, '2027-01-10');

  // 6. Same-month range "20 – 27 December 2026"
  const sculpture = sanitizeWithCoords(byId.sculpture_walk);
  assert.equal(sculpture.schedule.start_date, '2026-12-20');
  assert.equal(sculpture.schedule.end_date, '2026-12-27');
  assert.equal(sculpture.schedule.start_time, '09:00');
  assert.equal(sculpture.schedule.end_time, '16:00');

  // 7. Perpetual weekly with past ArticleReleaseDate and "12.00 noon"
  const market = sanitizeWithCoords(byId.farmers_market);
  assert.equal(market.schedule.recurrence, 'weekly');
  assert.equal(market.schedule.day_of_week, 6);
  assert.equal(market.schedule.start_date, null);
  assert.equal(market.schedule.end_date, null);
  assert.equal(market.schedule.start_time, '08:00');
  assert.equal(market.schedule.end_time, '12:00');
  assert.equal(market.expire_at, null);

  // 8. Finite weekly series with explicit start & end
  const wellWise = sanitizeWithCoords(byId.well_and_wise);
  assert.equal(wellWise.schedule.recurrence, 'weekly');
  assert.equal(wellWise.schedule.day_of_week, 3);
  assert.equal(wellWise.schedule.start_date, '2026-08-12');
  assert.equal(wellWise.schedule.end_date, '2026-12-12');
  assert.equal(wellWise.schedule.start_time, '11:00');
  assert.equal(wellWise.schedule.end_time, '12:30');

  // 9. End-bounded finite weekly series ("until 16 December 2026")
  const wedRun = sanitizeWithCoords(byId.wednesday_run);
  assert.equal(wedRun.schedule.recurrence, 'weekly');
  assert.equal(wedRun.schedule.day_of_week, 3);
  assert.equal(wedRun.schedule.start_date, null);
  assert.equal(wedRun.schedule.end_date, '2026-12-16');
  assert.equal(wedRun.schedule.start_time, '18:00');
  assert.equal(wedRun.schedule.end_time, '19:00');

  // 10. Fortnightly non-weekly recurrence
  const storytime = sanitizeWithCoords(byId.fortnightly_storytime);
  assert.equal(storytime.schedule.recurrence, 'none');
  assert.equal(storytime.schedule.start_date, '2026-12-11');
  assert.equal(storytime.schedule.end_date, null);
  assert.equal(storytime.schedule.start_time, '09:30');
  assert.equal(storytime.schedule.end_time, '10:00');

  // 11. Monthly non-weekly recurrence
  const cowork = sanitizeWithCoords(byId.coworking_monthly);
  assert.equal(cowork.schedule.recurrence, 'none');
  assert.equal(cowork.schedule.start_date, '2026-12-13');
  assert.equal(cowork.schedule.end_date, null);
  assert.equal(cowork.schedule.start_time, '09:00');
  assert.equal(cowork.schedule.end_time, '15:00');

  // 12. Undated modern record preserves start_time: null
  assert.equal(byId.undated_club.start_time, null);
});

test('Kentico/Kendo adapter retries transient 503/timeout via fetchWithRetry', async () => {
  let calls = 0;
  const crawler = createKenticoKendoCrawler(
    {
      source: 'test_kendo_retry',
      label: 'Test Kendo Retry',
      endpoint: 'https://example.wa.gov.au/api/events',
      baseUrl: 'https://example.wa.gov.au'
    },
    {
      pageDelayMs: 0,
      retryBaseDelayMs: 1,
      retryJitterMs: 0,
      delayFn: async () => {},
      now: new Date('2026-12-01T00:00:00Z'),
      fetchFn: async () => {
        calls += 1;
        if (calls === 1) {
          return { ok: false, status: 503, statusText: 'Service Unavailable', headers: new Headers() };
        }
        return {
          ok: true,
          async json() {
            return {
              Total: 1,
              Data: [
                {
                  ArticleTitle: 'Kendo Retry Event',
                  Categories: ['Sports'],
                  EventLocationTitle: 'Stirling Leisure Centre',
                  ArticleReleaseDate: '2026-12-15T09:00:00',
                  ArticleReleaseDateString: '15 December 2026',
                  PageUrl: '/events/kendo-retry'
                }
              ]
            };
          }
        };
      }
    }
  );

  const items = await crawler.fetchListings();
  assert.equal(calls, 2);
  assert.equal(items.length, 1);
  assert.equal(items[0].title, 'Kendo Retry Event');
});



