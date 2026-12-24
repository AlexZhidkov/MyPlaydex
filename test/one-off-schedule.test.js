import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { filterAndNormalizeGeminiActivities } from '../src/web-activity-extractor.js';
import { deduplicateActivities } from '../src/activity-deduplicator.js';
import { sanitizeActivity } from '../src/sanitizer.js';
import { buildCockburnSchedule } from '../src/crawlers/cockburn-crawler.js';
import { createKenticoAwPageTypeListingCrawler } from '../src/crawlers/kentico-aw-pagetypelisting-adapter.js';
import { createFremantleCrawler, FREMANTLE_ENDPOINT } from '../src/crawlers/fremantle-crawler.js';

// Titles, descriptions, weekdays and start times are taken from the records in issue #141.
const now = new Date('2026-12-24T10:00:00+08:00');
const scrapedUrl = 'https://venue.example.com.au/whats-on';

function extract(item, at = now) {
  return filterAndNormalizeGeminiActivities(
    [{ is_noise: false, confidence: 'high', start_date: null, end_date: null, ...item }],
    { scrapedUrl, now: at }
  );
}

function assertOneOff(schedule, startDate, endDate = startDate) {
  assert.equal(schedule.recurrence, 'none');
  assert.equal(schedule.start_date, startDate);
  assert.equal(schedule.end_date, endDate);
}

describe('Website extraction: one-off Activities are never published as weekly (Issue #141)', () => {
  it('dates HYBRID MINDS from "Friday 5th March 2027"', () => {
    const [activity] = extract({
      title: 'HYBRID MINDS - PERTH',
      description: 'Friday 5th March 2027 || 6pm',
      weekday: 'Friday',
      start_time: '18:00'
    });
    assertOneOff(activity.schedule, '2027-03-05');
    assert.equal(activity.schedule.start_time, '18:00');
    assert.equal(activity.start_date, '2027-03-05T18:00:00+08:00');
  });

  it('dates Kidchella from the year-less "Thursday 31 December"', () => {
    const [activity] = extract({
      title: 'Kidchella New Years Eve',
      description: 'We’re bringing a little festival magic to Victoria Park Hotel this New Year’s Eve! Join us on Thursday 31 December for Kidchella, a colourful celebration packed with fun for the kids.',
      weekday: 'Thursday',
      start_time: '18:30'
    });
    assertOneOff(activity.schedule, '2026-12-31');
  });

  it('dates SUB/Stance032 from NYE in its title', () => {
    const [activity] = extract({
      title: 'SUB/Stance032 - NYE @ 201 Below w/ Tech Dreams',
      description: '',
      weekday: 'Thursday',
      start_time: '18:00'
    });
    assertOneOff(activity.schedule, '2026-12-31');
  });

  it('drops the FINAL Super Sundowner of Summer, which is a one-off with no resolvable date', () => {
    assert.deepEqual(extract({
      title: 'FINAL Super Sundowner of Summer | Breathwork + Live Music',
      description: 'The final Super Sundowner at the Quarry this summer season featuring breathwork and live music.',
      weekday: 'Thursday',
      start_time: '17:30'
    }), []);
  });
});

function sanitizedActivity(overrides) {
  return sanitizeActivity({
    title: 'HYBRID MINDS - PERTH',
    venue: { id: 'venue_metro_city', name: 'Metro City', address: '146 Roe St, Northbridge', coordinates: { lat: -31.9486, lng: 115.8596 } },
    category: 'music',
    ...overrides
  }, { now });
}

describe('Merging: a mislabelled weekly record cannot erase a one-off date (Issue #141)', () => {
  const eventbrite = () => sanitizedActivity({
    source: 'eventbrite',
    source_id: '2006106574768',
    source_url: 'https://www.eventbrite.com.au/e/hybrid-minds-perth-tickets-2006106574768',
    description: 'Friday 5th March 2027 || 6pm',
    start_time: '2027-03-05T18:00:00+08:00',
    end_time: '2027-03-05T23:00:00+08:00'
  });
  // As stored before the fix: the website path had already lost the date.
  const mislabelledWebsite = () => ({
    ...sanitizedActivity({
      source: 'organizer_website',
      source_id: '2848ff0fdf4b4029',
      source_url: 'https://www.eventbrite.com.au/e/hybrid-minds-perth-tickets-2006106574768'
    }),
    schedule: { recurrence: 'weekly', day_of_week: 5, start_date: null, end_date: null, start_time: '18:00', end_time: null },
    expire_at: null
  });

  for (const [label, incoming, existing] of [
    ['a stored Eventbrite Activity', mislabelledWebsite, eventbrite],
    ['a stored mislabelled weekly Activity', eventbrite, mislabelledWebsite]
  ]) {
    it(`keeps the Eventbrite date when merging into ${label}`, () => {
      const { activitiesToUpsert } = deduplicateActivities([incoming()], [existing()]);
      assert.equal(activitiesToUpsert.length, 1);
      assert.equal(activitiesToUpsert[0].source_keys.length, 2);
      assertOneOff(activitiesToUpsert[0].schedule, '2027-03-05');
      assert.equal(new Date(activitiesToUpsert[0].expire_at).toISOString().slice(0, 4), '2027');
    });
  }
});

describe('Year-less dates resolve to the right year across a year boundary (Issue #141)', () => {
  const cases = [
    ['next January, seen in December', 'Friday 8 January', 'Friday', '2026-12-24', '2027-01-08'],
    ['without a stated weekday', '8th January', 'Friday', '2026-12-24', '2027-01-08'],
    ['same December', 'Thursday 31 December', 'Thursday', '2026-12-24', '2026-12-31']
  ];
  for (const [label, description, weekday, today, expected] of cases) {
    it(label, () => {
      const [activity] = extract({ title: 'Rooftop Party', description, weekday }, new Date(`${today}T10:00:00+08:00`));
      assertOneOff(activity.schedule, expected);
    });
  }

  it('treats last December, still on the page in January, as past rather than next year', () => {
    assert.deepEqual(
      extract({ title: 'Rooftop Party', description: 'Thursday 31 December', weekday: 'Thursday' }, new Date('2027-01-05T10:00:00+08:00')),
      []
    );
  });
});

describe('One-off dates in other written forms (Issue #141)', () => {
  it('keeps both days of "16 and 17 January 2027"', () => {
    const [activity] = extract({ title: 'Meditation and Mindset Workshop - Perth - 16 and 17 January 2027', weekday: 'Saturday' });
    assertOneOff(activity.schedule, '2027-01-16', '2027-01-17');
  });

  it('reads a month-first date', () => {
    const [activity] = extract({ title: 'Speaking Up', description: 'Friday, February 5, 2027, 9 AM - 12 PM', weekday: 'Friday' });
    assertOneOff(activity.schedule, '2027-02-05');
  });
});

describe('One-offs whose text carries other dates or wording (Issue #141)', () => {
  it('ignores a ticket sale date on another weekday', () => {
    const [activity] = extract({ title: 'HYBRID MINDS', description: 'Friday 5th March 2027. Tickets on sale Monday 1 February 2027.', weekday: 'Friday' });
    assertOneOff(activity.schedule, '2027-03-05');
  });

  it('ignores a ticket sale date on the same weekday', () => {
    const [activity] = extract({ title: 'HYBRID MINDS', description: 'Friday 5th March 2027. Tickets on sale Friday 29 January 2027.', weekday: 'Friday' });
    assertOneOff(activity.schedule, '2027-03-05');
  });

  it('reads "Doors open" as the Activity date', () => {
    const [activity] = extract({ title: 'HYBRID MINDS', description: 'Doors open Friday 5th March 2027, 6pm', weekday: 'Friday' });
    assertOneOff(activity.schedule, '2027-03-05');
  });

  it('drops an undated one-off whose description, not title, calls it the final one', () => {
    assert.deepEqual(extract({ title: 'Super Sundowner', description: 'The final Super Sundowner of summer.', weekday: 'Thursday' }), []);
  });
});

describe('Genuine weekly Activities stay weekly (Issue #141)', () => {
  const genuine = [
    ['a bare timetable class', 'Tuesday Evening Badminton', 'Beginners welcome.', 'Tuesday'],
    ['a year in the title', 'HWA Junior Indoor League 2026 - 5/6 Mixed', '', 'Sunday'],
    ['a season', 'Girls Only Summer Sessions', 'Summer season 2026/27.', 'Friday'],
    ['a season span', 'Golf Croquet - Social (Summer)', 'Later session 6.45 pm – 10.00 pm. Applicable 1 Oct to 31 May.', 'Wednesday'],
    ['a month-first season span', 'League Competitions', 'Running from August 24th, 2026 to February 25th, 2027.', 'Monday'],
    ['term wording', 'Zumba Kids', 'School term only. Final class of the year is Tuesday 29 December.', 'Tuesday'],
    ['a term start date', 'Junior Squad', 'Term 1 starts Monday 1 February 2027.', 'Monday'],
    ['a start date without term wording', 'Beginner Pilates', 'New block commencing Monday 1 February 2027.', 'Monday'],
    ['a cancelled date', 'Social Tennis', 'No play on Friday 25 December.', 'Friday'],
    ['public-holiday exceptions', 'Satellite Badminton', "The club operates on most Mondays, excluding Christmas and New Year's Eve.", 'Monday'],
    ['a bookings date', 'The Polar Express at Karrinyup', 'Free sessions through November. Bookings open 22 October.', 'Thursday'],
    ['an unrelated date on another weekday', 'Social Bridge', 'Our open day is Saturday 13 February 2027.', 'Tuesday'],
    ['a dated example beside "every"', 'Chess Club', 'Every Friday. Next session Friday 8 January 2027.', 'Friday'],
    ['its next session', 'Social Futsal', 'Tuesday nights 6pm. Next class Tuesday 5 January 2027.', 'Tuesday'],
    ['its next session, without other cues', 'Social Futsal', 'Next class: Tuesday 5 January 2027.', 'Tuesday'],
    ['a labelled start date', 'Mixed Netball', 'Season start date: Tuesday 2 February 2027.', 'Tuesday'],
    ['an excluded date', 'Mixed Netball', 'Excludes Monday 28 December', 'Monday'],
    ['a founding date', 'Rotary Bridge', 'Meets at the hall. Established 5 May 2010.', 'Wednesday'],
    ['a last session before a break', 'Gentle Yoga', 'Last class for 2026 is Tuesday 22 December.', 'Tuesday'],
    ['an open-ended start', 'Gentle Yoga', 'Tuesday 2 February 2027 onwards', 'Tuesday'],
    ['the last game of the season', 'Mixed Netball', 'The last game of the season is a double header.', 'Tuesday'],
    ['numbers beside the word "may"', 'Kids Judo', 'Children aged 8 to 12 may join.', 'Saturday']
  ];
  for (const [label, title, description, weekday] of genuine) {
    it(label, () => {
      const [activity] = extract({ title, description, weekday, start_time: '18:00' });
      assert.equal(activity.schedule.recurrence, 'weekly');
      assert.equal(activity.schedule.start_date, null);
    });
  }

  it('still absorbs a dated occurrence of a genuine weekly Activity when merging (ADR 0010)', () => {
    const base = { title: 'Friday Night Futsal', venue: { id: 'venue_loftus', name: 'Loftus Centre', coordinates: { lat: -31.94, lng: 115.85 } } };
    const weekly = sanitizeActivity({ ...base, source: 'organizer_website', source_id: 'w1', description: 'Every Friday.', recurrence: 'weekly', day_of_week: 5, start_time: '18:00' }, { now });
    const dated = sanitizeActivity({ ...base, source: 'eventbrite', source_id: 'e1', description: 'Friday 8 January 2027', start_time: '2027-01-08T18:00:00+08:00' }, { now });
    const { activitiesToUpsert } = deduplicateActivities([dated], [weekly]);
    assert.equal(activitiesToUpsert.length, 1);
    assert.equal(activitiesToUpsert[0].schedule.recurrence, 'weekly');
  });
});

describe('Sanitization applies the rule to every other source (Issue #141)', () => {
  const sanitize = overrides => sanitizedActivity({ source: 'council', source_id: 'c1', ...overrides }).schedule;

  it('dates a weekly-labelled Activity from its description', () => {
    assertOneOff(sanitize({ description: 'Friday 5th March 2027 || 6pm', recurrence: 'weekly', day_of_week: 5 }), '2027-03-05');
  });

  it('leaves an undated one-off unscheduled rather than weekly', () => {
    const schedule = sanitize({ title: 'FINAL Super Sundowner of Summer', recurrence: 'weekly', day_of_week: 4 });
    assertOneOff(schedule, null);
    assert.equal(schedule.day_of_week, null);
  });

  it('reads ordinal and year-less dates from schedule text', () => {
    const ordinal = sanitize({ start_time: 'Friday 5th March 2027, 6pm' });
    assertOneOff(ordinal, '2027-03-05', null);
    assert.equal(ordinal.start_time, '18:00');
    assertOneOff(sanitize({ start_time: 'Thursday 31 December, 6pm' }), '2026-12-31', null);
    assertOneOff(sanitize({ start_time: '1 October - 31 May' }), '2026-10-01', '2027-05-31');
  });
});

describe('Council date fields: a weekday beside a date is that date (Issue #141)', () => {
  const councilNow = new Date('2026-12-24T10:00:00+08:00');

  async function crawlFremantle(dateFrequency) {
    const crawler = createFremantleCrawler({
      now: councilNow,
      pageDelayMs: 0,
      detailDelayMs: 0,
      hydrateDetail: 'always',
      fetchFn: async url => url === FREMANTLE_ENDPOINT
        ? {
            ok: true,
            async json() {
              return {
                data: [{ id: 701, title: 'Harbour Concert', permalink: 'https://www.fremantle.wa.gov.au/events/harbour-concert/' }],
                sorted_events: [{ post: { ID: 701 }, next_date: '2027-03-05' }],
                htmlResult: '<article class="card" data-post-id="701"><h4 class="card-title">Harbour Concert</h4></article>'
              };
            }
          }
        : {
            ok: true,
            async text() {
              return `<div class="event-type-family">
                <div class="eventdetail-icontext"><div class="text"><div class="text-label">Date / Frequency</div><div>${dateFrequency}</div></div></div>
                <div class="eventdetail-icontext"><div class="text"><div class="text-label">Time</div><div>6:00 pm - 8:00 pm</div></div></div>
              </div>`;
            }
          }
    });
    const [listing] = await crawler.fetchListings();
    return sanitizeActivity({ ...listing, coordinates: { lat: -32.05, lng: 115.75 } }, { now: councilNow }).schedule;
  }

  it('Fremantle: "Friday 5th March 2027" is one-off, "Friday" and "Fridays | 5 Feb - 26 Mar" are weekly', async () => {
    const dated = await crawlFremantle('Friday 5th March 2027');
    assertOneOff(dated, '2027-03-05');
    assert.equal(dated.start_time, '18:00');
    assert.equal((await crawlFremantle('Friday')).recurrence, 'weekly');
    assert.equal((await crawlFremantle('Fridays | 5 Feb - 26 Mar')).recurrence, 'weekly');
    assert.equal((await crawlFremantle('Friday 5 February - Friday 26 March 2027')).recurrence, 'weekly');
  });

  it('Fremantle: weekday-to-weekday festival dates are a range, and a month without a day is a season', async () => {
    assert.equal((await crawlFremantle('Friday 5 February - Sunday 21 February 2027')).recurrence, 'none');
    assert.equal((await crawlFremantle('Wednesday mornings in February')).recurrence, 'weekly');
    assert.equal((await crawlFremantle('Tuesday 2 February 2027 onwards')).recurrence, 'weekly');
  });

  it('Kentico councils: keeps weekly Activities whose year-less start or exception date has passed', async () => {
    const dateTexts = ['Tuesday from 6 October', 'Tuesday (except 3 November)', 'Thursday 31 December', 'Friday 5 February - Sunday 21 February 2027'];
    const crawler = createKenticoAwPageTypeListingCrawler(
      { source: 'joondalup', label: 'Joondalup', endpoint: 'https://council.example/api', baseUrl: 'https://council.example', searchIndex: 'Events', orderBy: '', pageSize: 10, firstPageSize: 10, parameters: [] },
      {
        now: councilNow,
        pageDelayMs: 0,
        fetchFn: async () => ({
          ok: true,
          async json() {
            return {
              htmlResult: dateTexts.map((dateText, i) => `
                <article class="card"><a href="/events/e${i}" class="hotbox"><h4 class="card-title">Session ${i}</h4><ul>
                  <li><span class="fa-li"><i class="fa-regular fa-calendar"></i></span>${dateText}</li>
                  <li><span class="fa-li"><i class="fa-regular fa-location-smile"></i></span>Test Park</li>
                </ul></a></article>`).join('')
                + '<input id="recordCountValue" value="4" type="hidden"/><input id="hasnextpage" value="false" type="hidden"/>'
            };
          }
        })
      }
    );
    const schedules = (await crawler.fetchListings()).map(listing =>
      sanitizeActivity({ ...listing, coordinates: { lat: -31.74, lng: 115.76 } }, { now: councilNow }).schedule);
    assert.deepEqual(schedules.map(s => s.recurrence), ['weekly', 'weekly', 'none', 'none']);
    assertOneOff(schedules[2], '2026-12-31', null);
    assertOneOff(schedules[3], '2027-02-05', '2027-02-21');
  });

  it('Cockburn: info text "Friday 5 March 2027" is one-off, "Friday mornings" is weekly', () => {
    const card = infoText => buildCockburnSchedule({ dateText: '', timeText: '6-8pm', infoText });
    const dated = card('Friday 5 March 2027');
    assert.equal(dated.recurrence, 'none');
    assertOneOff(sanitizedActivity({ source: 'cockburn', source_id: 'x', start_time: dated.startTime, recurrence: dated.recurrence }).schedule, '2027-03-05', null);
    for (const weekly of ['Friday mornings', 'Friday during school term, starts 5 February 2027', 'Friday from 5 February 2027', 'Friday (closed 25 December)']) {
      assert.equal(card(weekly).recurrence, 'weekly', weekly);
    }
    assert.equal(card('Registrations close 5 March 2027').startTime, '6pm - 8pm');
  });
});
