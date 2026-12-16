import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CANONICAL_CATEGORIES,
  CANONICAL_GENDERS,
  CANONICAL_AGES,
  CANONICAL_RECURRENCES,
  computeActivityExpireAt,
  computeScheduleDayOfWeek,
  normalizeCuratedFields,
  mergeCuratedFields,
  isValidHttpUrl,
  isFallbackVenueOrCentroid,
  resolveRemainingReviewReason,
  clearPossibleDuplicateFlag
} from '../public/shared/listing-domain.js';

test('listing-domain exposes canonical constants', () => {
  assert.ok(CANONICAL_CATEGORIES.includes('sports'));
  assert.deepEqual(CANONICAL_GENDERS, ['all', 'women_only', 'men_only']);
  assert.deepEqual(CANONICAL_AGES, ['all', 'adults', 'juniors', 'masters']);
  assert.deepEqual(CANONICAL_RECURRENCES, ['none', 'weekly']);
});

test('computeScheduleDayOfWeek derives day_of_week for non-weekly and weekly schedules', () => {
  // 2026-11-28 is a Saturday (6)
  assert.equal(
    computeScheduleDayOfWeek({ recurrence: 'none', start_date: '2026-11-28', day_of_week: 2 }),
    6
  );
  // Weekly respects explicit day_of_week 0..6
  assert.equal(
    computeScheduleDayOfWeek({ recurrence: 'weekly', start_date: '2026-11-28', day_of_week: 3 }),
    3
  );
  // Weekly falls back to start_date when day_of_week is null/missing
  assert.equal(
    computeScheduleDayOfWeek({ recurrence: 'weekly', start_date: '2026-11-28', day_of_week: null }),
    6
  );
  assert.equal(computeScheduleDayOfWeek({ recurrence: 'none', start_date: null }), null);
});

test('computeActivityExpireAt handles non-recurring, finite weekly, and perpetual weekly', () => {
  const nonRecurring = computeActivityExpireAt({ recurrence: 'none', start_date: '2026-12-01' });
  assert.equal(nonRecurring.toISOString(), '2026-12-02T16:00:00.000Z');

  const finiteWeekly = computeActivityExpireAt({
    recurrence: 'weekly',
    start_date: '2026-11-01',
    end_date: '2026-12-10'
  });
  assert.equal(finiteWeekly.toISOString(), '2026-12-11T16:00:00.000Z');

  const perpetualWeekly = computeActivityExpireAt({
    recurrence: 'weekly',
    start_date: '2026-11-01',
    end_date: null
  });
  assert.equal(perpetualWeekly, null);
});

test('normalizeCuratedFields and mergeCuratedFields deduplicate and preserve order', () => {
  assert.deepEqual(normalizeCuratedFields([' title ', '', 'title', 42, 'venue.name']), ['title', 'venue.name']);
  assert.deepEqual(
    mergeCuratedFields(['title', 'description'], ['description', 'schedule', 'title']),
    ['title', 'description', 'schedule']
  );
});

test('isValidHttpUrl accepts http/https URLs and rejects invalid or non-http schemes', () => {
  assert.equal(isValidHttpUrl('https://example.com/path'), true);
  assert.equal(isValidHttpUrl('  http://perth.wa.gov.au  '), true);
  assert.equal(isValidHttpUrl('javascript:alert(1)'), false);
  assert.equal(isValidHttpUrl('ftp://example.com'), false);
  assert.equal(isValidHttpUrl('not a url'), false);
  assert.equal(isValidHttpUrl(''), false);
  assert.equal(isValidHttpUrl(null), false);
});

test('isFallbackVenueOrCentroid detects unmatched venues and suburb centroids', () => {
  assert.equal(isFallbackVenueOrCentroid({ review_reason: 'unmatched_venue' }), true);
  assert.equal(isFallbackVenueOrCentroid({ venue: { is_fallback: true, id: 'v1' } }), true);
  assert.equal(isFallbackVenueOrCentroid({ venue: { id: 'venue_unmatched_123' } }), true);
  assert.equal(
    isFallbackVenueOrCentroid({
      venue: { id: 'v_suburb', coordinates: { lat: -31.9526, lng: 115.861 } }
    }),
    true
  );
  assert.equal(
    isFallbackVenueOrCentroid({
      venue: {
        id: 'v_real',
        google_place_id: 'ChIJ123',
        coordinates: { lat: -31.9526, lng: 115.861 }
      },
      organizer: { id: 'org_1' },
      schedule: { start_time: '18:00' }
    }),
    false
  );
});

test('resolveRemainingReviewReason and clearPossibleDuplicateFlag preserve remaining reasons', () => {
  const withFallbackVenueAndMissingTime = {
    id: 'act_1',
    needs_review: true,
    review_reason: 'possible_duplicate',
    duplicate_candidate_id: 'act_2',
    duplicate_review: { verdict: 'duplicate', confidence: 'low' },
    venue: { id: 'venue_unmatched_a', is_fallback: true },
    organizer: { id: 'org_1' },
    schedule: { start_time: null }
  };

  assert.equal(resolveRemainingReviewReason(withFallbackVenueAndMissingTime), 'unmatched_venue');
  const clearedWithFallback = clearPossibleDuplicateFlag(withFallbackVenueAndMissingTime);
  assert.equal(clearedWithFallback.needs_review, true);
  assert.equal(clearedWithFallback.review_reason, 'unmatched_venue');
  assert.equal(clearedWithFallback.duplicate_candidate_id, null);
  assert.equal(clearedWithFallback.duplicate_review, null);

  const missingTimeOnly = {
    id: 'act_3',
    needs_review: true,
    review_reason: 'possible_duplicate',
    duplicate_candidate_id: 'act_4',
    venue: { id: 'v_real', google_place_id: 'ChIJ1', coordinates: { lat: -32.01, lng: 115.85 } },
    organizer: { id: 'org_1' },
    schedule: { start_time: '' }
  };
  assert.equal(resolveRemainingReviewReason(missingTimeOnly), 'missing_start_time');
  assert.equal(clearPossibleDuplicateFlag(missingTimeOnly).review_reason, 'missing_start_time');

  const cleanActivity = {
    id: 'act_5',
    needs_review: true,
    review_reason: 'possible_duplicate',
    duplicate_candidate_id: 'act_6',
    venue: { id: 'v_real', google_place_id: 'ChIJ1', coordinates: { lat: -32.01, lng: 115.85 } },
    organizer: { id: 'org_1' },
    schedule: { start_time: '09:00' }
  };
  assert.equal(resolveRemainingReviewReason(cleanActivity), null);
  const clearedClean = clearPossibleDuplicateFlag(cleanActivity);
  assert.equal(clearedClean.needs_review, false);
  assert.equal(clearedClean.review_reason, null);
});
