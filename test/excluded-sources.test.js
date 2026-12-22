import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  EXCLUDED_FIXTURE_PATH_SEGMENTS,
  EXCLUDED_FIXTURE_PORTAL_DOMAINS,
  classifyExcludedFixtureUrl,
  isExcludedFixturePath,
  isExcludedFixturePortalHost,
  isExcludedFixtureUrl
} from '../src/excluded-sources.js';

describe('Shared Excluded Sources (sports fixture portals & match-draw paths)', () => {
  it('matches dedicated fixture portal domains and subdomains while allowing hybrid club hosts', () => {
    assert.ok(EXCLUDED_FIXTURE_PORTAL_DOMAINS.includes('spawtz.com'));
    assert.ok(EXCLUDED_FIXTURE_PORTAL_DOMAINS.includes('playhq.com'));
    assert.ok(EXCLUDED_FIXTURE_PORTAL_DOMAINS.includes('sportingpulse.net'));
    assert.ok(!EXCLUDED_FIXTURE_PORTAL_DOMAINS.includes('revolutionise.com.au'));

    assert.equal(isExcludedFixturePortalHost('https://indoorbeach.spawtz.com/External/Fixtures'), true);
    assert.equal(isExcludedFixturePortalHost('https://www.playhq.com/basketball-wa'), true);
    assert.equal(isExcludedFixturePortalHost('http://www.southmandurahjfc.sportingpulse.net/'), true);
    assert.equal(isExcludedFixturePortalHost('indoorbeach.spawtz.com'), true);
    assert.equal(isExcludedFixturePortalHost('sub.gameday.com.au'), true);

    assert.equal(isExcludedFixturePortalHost('https://club.revolutionise.com.au/events'), false);
    assert.equal(isExcludedFixturePortalHost('https://indoorbeach.com.au/player-hub'), false);
    assert.equal(isExcludedFixturePortalHost(''), false);
    assert.equal(isExcludedFixturePortalHost(null), false);
  });

  it('matches excluded fixture/ladder/draw path segments and PDF filenames without false positives', () => {
    assert.ok(EXCLUDED_FIXTURE_PATH_SEGMENTS.includes('fixtures'));
    assert.ok(EXCLUDED_FIXTURE_PATH_SEGMENTS.includes('ladders'));
    assert.ok(EXCLUDED_FIXTURE_PATH_SEGMENTS.includes('draws'));

    assert.equal(isExcludedFixturePath('https://club.revolutionise.com.au/fixtures'), true);
    assert.equal(isExcludedFixturePath('https://club.org.au/External/Fixtures'), true);
    assert.equal(isExcludedFixturePath('https://club.org.au/2026/ladders/div-a'), true);
    assert.equal(isExcludedFixturePath('https://club.org.au/draws'), true);
    assert.equal(isExcludedFixturePath('https://club.org.au/standings'), true);
    assert.equal(isExcludedFixturePath('https://club.org.au/results'), true);
    assert.equal(isExcludedFixturePath('https://club.org.au/match-centre/round-4'), true);
    assert.equal(isExcludedFixturePath('https://club.org.au/scores'), true);
    assert.equal(isExcludedFixturePath('https://club.org.au/docs/summer-fixtures-2027.pdf'), true);
    assert.equal(isExcludedFixturePath('https://club.org.au/docs/division-ladder.pdf'), true);

    assert.equal(isExcludedFixturePath('https://indoorbeach.com.au/player-hub'), false);
    assert.equal(isExcludedFixturePath('https://club.revolutionise.com.au/events'), false);
    assert.equal(isExcludedFixturePath('https://club.org.au/timetable'), false);
    assert.equal(isExcludedFixturePath('https://club.org.au/drawing-class'), false);
    assert.equal(isExcludedFixturePath('https://club.org.au/docs/group-fitness-timetable.pdf'), false);
  });

  it('classifies excluded URLs by domain vs path reason', () => {
    assert.deepEqual(
      classifyExcludedFixtureUrl('https://indoorbeach.spawtz.com/External/Fixtures'),
      { excluded: true, reason: 'fixture_portal_domain' }
    );
    assert.deepEqual(
      classifyExcludedFixtureUrl('https://club.revolutionise.com.au/fixtures/summer'),
      { excluded: true, reason: 'fixture_path' }
    );
    assert.deepEqual(
      classifyExcludedFixtureUrl('https://indoorbeach.com.au/player-hub'),
      { excluded: false, reason: null }
    );
    assert.equal(isExcludedFixtureUrl('https://indoorbeach.spawtz.com/External/Fixtures'), true);
    assert.equal(isExcludedFixtureUrl('https://indoorbeach.com.au/player-hub'), false);
  });
});
