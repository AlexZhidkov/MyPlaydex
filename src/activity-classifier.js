/**
 * Activity Category & Sport Subcategory Classifier (`gemini-decision-2`)
 * Evaluates both top-level `category` (13 options) and `sport_subcategory` (17 options)
 * in a single Decisions API call, skips curated/deterministic/unchanged Activities via
 * `classification_meta.input_hash`, and computes mode category roll-ups for Organizers & Venues.
 */

import { createHash } from 'node:crypto';
import {
  CANONICAL_CATEGORIES,
  CANONICAL_SPORT_SLUGS,
  CATEGORY_TAXONOMY_VERSION
} from '../public/shared/listing-domain.js';
import { DEFAULT_GEMINI_DECISION_MODEL } from './gemini-decision-client.js';

export const DETERMINISTIC_CATEGORY_SOURCES = Object.freeze(new Set(['volleyball_wa']));
export const DEFAULT_CONFIDENCE_THRESHOLD = 0.50;
export const DEFAULT_SPORT_CONFIDENCE_THRESHOLD = 0.50;
export const MAX_CLASSIFICATION_DESCRIPTION_CHARS = 600;

export const CATEGORY_CRITERIA = Object.freeze({
  sports: 'Organized or social sports, athletic training, martial arts, swimming, cycling, running, walking groups, fitness classes, gym programs, sporting matches, or spectator sports.',
  health: 'Yoga, pilates, meditation, breathwork, sound healing, mental health, medical/hospital info sessions, nutrition, or holistic wellness.',
  arts: 'Visual arts, exhibitions, galleries, theatre, stand-up comedy, improv, dance classes/performances (non-fitness), cinema/movie screenings, literature, author talks, or cultural shows.',
  music: 'Live music concerts, gigs, bands, choirs, orchestras, DJ sets, recitals, or music lessons.',
  community: 'Civic meetings, council programs, volunteering, charity fundraisers, library clubs, multicultural/support groups, religious/carols, or neighbourhood gatherings.',
  family: 'Activities specifically for babies, toddlers, kids, families, school holidays, playgroups, storytime, rhymetime, family movie nights, or youth programs.',
  food: 'Dinners, brunches, cooking classes, wine/beer/coffee tastings, degustations, or food-focused dining gatherings.',
  hobbies: 'Hands-on crafts, pottery, painting workshops, knitting, sewing, board games, mahjong, chess, photography, gardening, or special-interest clubs.',
  outdoors: 'Hiking, bushwalks, nature/wildlife walks, kayak/outdoor adventure tours, guided walking tours, or conservation/trail expeditions.',
  business: 'Business networking (e.g. BNI), leadership, entrepreneurship, tech/AI forums, conferences, career workshops, or professional seminars.',
  markets: 'Farmers markets, craft/makers markets, Christmas markets, expos, fairs, fetes, swap meets, or street festivals.',
  social: 'Nightlife, club nights, raves, NYE/holiday parties, pub quiz/trivia nights, speed dating, singles mixers, or social nightlife.',
  other: 'Anything that does not clearly fit the categories above or lacks enough information to classify.'
});

export const SPORT_SUBCATEGORY_CRITERIA = Object.freeze({
  soccer: 'Soccer, football (association), or futsal.',
  volleyball: 'Indoor or beach volleyball.',
  basketball: 'Basketball, 3x3, or hoops.',
  afl: 'Australian Rules football (AFL, AFLW, Auskick, footy).',
  tennis: 'Lawn, hardcourt, or social tennis.',
  pickleball: 'Pickleball.',
  running: 'Running clubs, track, marathon, parkrun, or fun runs.',
  'social-fitness': 'Group fitness, bootcamp, CrossFit, HIIT, gym strength/conditioning, or Zumba fitness.',
  walking: 'Social walking groups or brisk walking clubs.',
  cricket: 'Cricket (outdoor, indoor, T20, junior blast).',
  'martial-arts': 'Karate, Brazilian Jiu-Jitsu (BJJ), judo, jodo, taekwondo, Muay Thai, kickboxing, MMA, boxing, aikido, kendo, or self-defense.',
  swimming: 'Lap swimming, masters swimming, squad training, or aquatics.',
  'water-sports': 'Rowing, regattas, sailing, kayaking, canoeing, paddleboarding, surfing, windsurfing, dragon boat, or water polo.',
  cycling: 'Road cycling, mountain biking (MTB), BMX, track cycling, or velodrome.',
  netball: 'Netball.',
  golf: 'Golf or driving range (excluding mini-golf entertainment).',
  other: 'Any other sport not listed above (e.g., squash, padel, badminton, archery, gymnastics, trampoline, roller skating, skateboarding, wrestling, orienteering).'
});

function sanitizeUtf16(value) {
  if (typeof value !== 'string') return '';
  return typeof value.toWellFormed === 'function'
    ? value.toWellFormed()
    : value.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?:[^\uD800-\uDBFF]|^)[\uDC00-\uDFFF]/g, '');
}

function truncateText(value, maxChars = MAX_CLASSIFICATION_DESCRIPTION_CHARS) {
  const clean = sanitizeUtf16(value).replace(/\s+/g, ' ').trim();
  if (!clean || clean.length <= maxChars) return clean;
  return sanitizeUtf16(clean.slice(0, maxChars));
}

function getOrganizerName(activity = {}) {
  return (
    activity?.organizer?.name ||
    activity?.organizer_name ||
    ''
  ).trim();
}

function getVenueName(activity = {}) {
  return (
    activity?.venue?.name ||
    activity?.venue_name ||
    ''
  ).trim();
}

/**
 * Computes a deterministic 16-char SHA-256 hash of the classification inputs + model/taxonomy version.
 *
 * @param {object} activity
 * @param {object} [options={}]
 * @returns {string}
 */
export function computeClassificationInputHash(
  activity = {},
  {
    model = DEFAULT_GEMINI_DECISION_MODEL,
    taxonomyVersion = CATEGORY_TAXONOMY_VERSION
  } = {}
) {
  const payload = JSON.stringify({
    taxonomyVersion,
    model,
    title: typeof activity.title === 'string' ? activity.title.trim() : '',
    description: truncateText(activity.description),
    organizerName: getOrganizerName(activity),
    venueName: getVenueName(activity)
  });

  return createHash('sha256').update(payload).digest('hex').slice(0, 16);
}

/**
 * Formats a concise plain-text prompt input (~100-250 tokens) for `gemini-decision-2`.
 *
 * @param {object} activity
 * @returns {string}
 */
export function buildClassificationInput(activity = {}) {
  const lines = [];
  if (activity.title) lines.push(`Title: ${String(activity.title).trim()}`);
  const desc = truncateText(activity.description);
  if (desc) lines.push(`Description: ${desc}`);
  const org = getOrganizerName(activity);
  if (org) lines.push(`Organizer: ${org}`);
  const venue = getVenueName(activity);
  if (venue) lines.push(`Venue: ${venue}`);
  if (activity.source) lines.push(`Source: ${String(activity.source).trim()}`);
  return lines.join('\n') || 'Title: (untitled)';
}

function hasCuratedCategory(doc) {
  if (!doc || !Array.isArray(doc.curated_fields)) return false;
  return doc.curated_fields.includes('category') || doc.curated_fields.includes('subcategory');
}

/**
 * Determines whether an Activity should be sent to `gemini-decision-2` or skipped/reused.
 *
 * @param {object} activity
 * @param {object|null} [existingDoc=null]
 * @param {object} [options={}]
 * @returns {{ classify: boolean, reason: string, inputHash?: string, reuseFromExisting?: boolean }}
 */
export function shouldClassifyActivity(
  activity = {},
  existingDoc = null,
  {
    model = DEFAULT_GEMINI_DECISION_MODEL,
    taxonomyVersion = CATEGORY_TAXONOMY_VERSION,
    force = false
  } = {}
) {
  if (hasCuratedCategory(existingDoc) || hasCuratedCategory(activity)) {
    return { classify: false, reason: 'curated' };
  }

  if (
    !force &&
    DETERMINISTIC_CATEGORY_SOURCES.has(activity.source) &&
    activity.category === 'sports' &&
    activity.subcategory &&
    activity.subcategory !== 'other'
  ) {
    return { classify: false, reason: 'deterministic_source' };
  }

  const inputHash = computeClassificationInputHash(activity, { model, taxonomyVersion });
  const existingMeta = existingDoc?.classification_meta;
  if (
    !force &&
    existingMeta &&
    existingMeta.input_hash === inputHash &&
    existingMeta.model === model &&
    existingMeta.taxonomy_version === taxonomyVersion &&
    CANONICAL_CATEGORIES.includes(existingDoc.category)
  ) {
    return { classify: false, reason: 'unchanged_hash', inputHash, reuseFromExisting: true };
  }

  return { classify: true, reason: 'eligible', inputHash };
}

function buildDecisionQuestions() {
  const categoryCriteria = {};
  for (const slug of CANONICAL_CATEGORIES) {
    categoryCriteria[slug] = CATEGORY_CRITERIA[slug] || '';
  }

  const sportCriteria = {};
  for (const slug of CANONICAL_SPORT_SLUGS) {
    sportCriteria[slug] = SPORT_SUBCATEGORY_CRITERIA[slug] || '';
  }

  return {
    category: {
      type: 'choice',
      instructions: 'Select the single best primary top-level category for this community activity.',
      criteria: categoryCriteria
    },
    sport_subcategory: {
      type: 'choice',
      instructions: 'If this activity is a sport or fitness activity, select the specific sport; otherwise select "other".',
      criteria: sportCriteria
    }
  };
}

const SHARED_DECISION_QUESTIONS = buildDecisionQuestions();

/**
 * Classifies a single Activity using `gemini-decision-2` in one 2-question call.
 *
 * @param {object} activity
 * @param {object} decisionClient
 * @param {object} [options={}]
 * @returns {Promise<object>} Updated activity copy with `category`, `subcategory`, `classification_meta`
 */
export async function classifyActivity(activity, decisionClient, options = {}) {
  const {
    confidenceThreshold = DEFAULT_CONFIDENCE_THRESHOLD,
    sportConfidenceThreshold = DEFAULT_SPORT_CONFIDENCE_THRESHOLD,
    taxonomyVersion = CATEGORY_TAXONOMY_VERSION,
    now = () => new Date().toISOString()
  } = options;

  const model = decisionClient?.model || DEFAULT_GEMINI_DECISION_MODEL;
  const inputHash = options.inputHash || computeClassificationInputHash(activity, { model, taxonomyVersion });
  const input = buildClassificationInput(activity);

  const response = await decisionClient.createDecision({
    input,
    questions: SHARED_DECISION_QUESTIONS
  });

  const catAnswer = response?.answers?.category;
  const sportAnswer = response?.answers?.sport_subcategory;

  const rawChoice = catAnswer?.choice;
  const catConfidence = typeof catAnswer?.confidence === 'number' ? catAnswer.confidence : 0;
  const resolvedCategory = (
    CANONICAL_CATEGORIES.includes(rawChoice) && catConfidence >= confidenceThreshold
  )
    ? rawChoice
    : 'other';

  const rawSportChoice = sportAnswer?.choice;
  const sportConfidence = typeof sportAnswer?.confidence === 'number' ? sportAnswer.confidence : 0;
  const resolvedSubcategory = resolvedCategory === 'sports'
    ? (CANONICAL_SPORT_SLUGS.includes(rawSportChoice) && sportConfidence >= sportConfidenceThreshold
      ? rawSportChoice
      : 'other')
    : resolvedCategory;

  return {
    ...activity,
    category: resolvedCategory,
    subcategory: resolvedSubcategory,
    classification_meta: {
      model,
      taxonomy_version: taxonomyVersion,
      input_hash: inputHash,
      confidence: Number(catConfidence.toFixed(4)),
      sport_confidence: Number(sportConfidence.toFixed(4)),
      classified_at: now()
    }
  };
}

/**
 * Classifies a batch of Activities with bounded concurrency, reusing unchanged hashes
 * and failing open to deterministic sanitizer categories if the API errors.
 *
 * @param {Array<object>} [activities=[]]
 * @param {object} [options={}]
 * @returns {Promise<{ activities: Array<object>, stats: object }>}
 */
export function createEmptyClassificationStats() {
  return {
    total: 0,
    classified: 0,
    reused: 0,
    skippedCurated: 0,
    skippedDeterministic: 0,
    fallbackOther: 0,
    failed: 0
  };
}

export function accumulateClassificationStats(target, source) {
  if (!source) return target;
  target.total += source.total ?? 0;
  target.classified += source.classified ?? 0;
  target.reused += source.reused ?? 0;
  target.skippedCurated += source.skippedCurated ?? 0;
  target.skippedDeterministic += source.skippedDeterministic ?? 0;
  target.fallbackOther += source.fallbackOther ?? 0;
  target.failed += source.failed ?? 0;
  return target;
}

export async function classifyActivitiesBatch(activities = [], options = {}) {
  const {
    decisionClient = null,
    existingById = null,
    concurrency = 6,
    force = false,
    confidenceThreshold = DEFAULT_CONFIDENCE_THRESHOLD,
    sportConfidenceThreshold = DEFAULT_SPORT_CONFIDENCE_THRESHOLD,
    taxonomyVersion = CATEGORY_TAXONOMY_VERSION,
    logger = console,
    now = () => new Date().toISOString()
  } = options;

  const list = Array.isArray(activities) ? activities : [];
  const stats = {
    ...createEmptyClassificationStats(),
    total: list.length
  };

  if (list.length === 0) {
    return { activities: [], stats };
  }

  const getExisting = (id) => {
    if (!id || !existingById) return null;
    if (existingById instanceof Map) return existingById.get(id) || null;
    return existingById[id] || null;
  };

  const results = new Array(list.length);
  const toClassify = [];
  const model = decisionClient?.model || DEFAULT_GEMINI_DECISION_MODEL;

  for (let i = 0; i < list.length; i++) {
    const act = list[i];
    const existingDoc = getExisting(act?.id);
    const gate = shouldClassifyActivity(act, existingDoc, { model, taxonomyVersion, force });

    if (!gate.classify) {
      if (gate.reason === 'curated') {
        stats.skippedCurated += 1;
        results[i] = act;
      } else if (gate.reason === 'deterministic_source') {
        stats.skippedDeterministic += 1;
        results[i] = act;
      } else if (gate.reuseFromExisting && existingDoc) {
        stats.reused += 1;
        results[i] = {
          ...act,
          category: existingDoc.category,
          subcategory: existingDoc.subcategory,
          classification_meta: existingDoc.classification_meta
        };
      } else {
        results[i] = act;
      }
      continue;
    }

    if (!decisionClient) {
      results[i] = act;
      continue;
    }

    toClassify.push({ index: i, activity: act, inputHash: gate.inputHash });
  }

  if (toClassify.length > 0 && decisionClient) {
    const workerCount = Math.max(1, Math.min(concurrency, toClassify.length));
    let cursor = 0;

    async function runWorker() {
      while (cursor < toClassify.length) {
        const current = toClassify[cursor];
        cursor += 1;
        if (!current) break;

        if (decisionClient.isCircuitOpen?.()) {
          stats.failed += 1;
          results[current.index] = current.activity;
          continue;
        }

        try {
          const classified = await classifyActivity(current.activity, decisionClient, {
            inputHash: current.inputHash,
            confidenceThreshold,
            sportConfidenceThreshold,
            taxonomyVersion,
            now
          });
          results[current.index] = classified;
          stats.classified += 1;
          if (classified.category === 'other') {
            stats.fallbackOther += 1;
          }
        } catch (err) {
          stats.failed += 1;
          results[current.index] = current.activity;
          logger?.warn?.(`Classification failed for ${current.activity?.id || 'activity'}: ${err.message}`);
        }
      }
    }

    await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
  }

  return { activities: results, stats };
}

/**
 * Computes mode-based `category`, `subcategory`, and `subcategories` roll-up
 * for a linked Organizer or Venue from its Activities.
 * Skips entities with curated category/subcategory or zero linked Activities.
 *
 * @param {object} entity
 * @param {Array<object>} [linkedActivities=[]]
 * @returns {{ category: string, subcategory: string, subcategories: string[] } | null}
 */
export function computeEntityCategoryRollup(entity, linkedActivities = []) {
  if (!entity || hasCuratedCategory(entity)) {
    return null;
  }

  const validActivities = (Array.isArray(linkedActivities) ? linkedActivities : [])
    .filter(a => a && CANONICAL_CATEGORIES.includes(a.category));

  if (validActivities.length === 0) {
    return null;
  }

  const categoryCounts = new Map();
  for (const act of validActivities) {
    categoryCounts.set(act.category, (categoryCounts.get(act.category) || 0) + 1);
  }

  let bestCategory = 'other';
  let bestCount = -1;
  for (const [cat, count] of categoryCounts.entries()) {
    if (count > bestCount || (count === bestCount && bestCategory === 'other' && cat !== 'other')) {
      bestCategory = cat;
      bestCount = count;
    }
  }

  if (bestCategory !== 'sports') {
    return {
      category: bestCategory,
      subcategory: bestCategory,
      subcategories: [bestCategory]
    };
  }

  const sportCounts = new Map();
  for (const act of validActivities) {
    if (act.category !== 'sports') continue;
    const sub = CANONICAL_SPORT_SLUGS.includes(act.subcategory) ? act.subcategory : 'other';
    sportCounts.set(sub, (sportCounts.get(sub) || 0) + 1);
  }

  const concreteSports = Array.from(sportCounts.entries())
    .filter(([sub]) => sub !== 'other')
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([sub]) => sub);

  if (concreteSports.length > 0) {
    return {
      category: 'sports',
      subcategory: concreteSports[0],
      subcategories: concreteSports
    };
  }

  return {
    category: 'sports',
    subcategory: 'other',
    subcategories: ['other']
  };
}
