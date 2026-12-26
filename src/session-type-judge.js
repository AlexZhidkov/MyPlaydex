/**
 * Session Type Judge (ADR 0024)
 * Asks `gemini-decision-2` which session type an already published Activity is, and saves each
 * judgement so that a cleanup removes exactly what its preview showed.
 */

import { createHash } from 'node:crypto';
import { buildClassificationInput } from './activity-classifier.js';
import { SESSION_TYPES, SESSION_TYPE_CRITERIA, SESSION_TYPE_RULE_VERSION, isExcludedSessionType } from './timetabled-classes.js';

const DEFAULT_CONCURRENCY = 8;

const QUESTIONS = Object.freeze({
  session_type: {
    type: 'choice',
    instructions: 'This entry repeats every week. Select what kind of session it is, judging by how a newcomer would attend.',
    criteria: SESSION_TYPE_CRITERIA
  }
});

function buildJudgementKey(input) {
  const digest = createHash('sha256').update(input).digest('hex').slice(0, 16);
  return `session_type|${SESSION_TYPE_RULE_VERSION}|${digest}`;
}

/**
 * @typedef {object} Judgement
 * @property {number} exclusionProbability - 0 to 1: how likely it is any session type the rule
 *   excludes. Summed, because the model is often torn between two types that are both excluded.
 */

function readJudgement(response) {
  const probabilities = response.answers.session_type?.probabilities;
  if (!SESSION_TYPES.every(type => typeof probabilities?.[type] === 'number')) return null;
  const exclusionProbability = SESSION_TYPES
    .filter(isExcludedSessionType)
    .reduce((total, type) => total + probabilities[type], 0);
  return { exclusionProbability };
}

/**
 * Judges Activities, asking once for those that differ only in day or time. An Activity that
 * could not be judged is absent from the result.
 *
 * @param {Array<object>} activities
 * @param {object} params
 * @param {object|null} params.decisionClient - Null uses saved judgements only
 * @param {object} params.cacheStore
 * @param {number} [params.concurrency]
 * @param {object} [params.logger]
 * @returns {Promise<Map<string, Judgement>>} Judgements by Activity ID
 */
export async function judgeSessionTypes(activities, { decisionClient, cacheStore, concurrency = DEFAULT_CONCURRENCY, logger = console }) {
  const groups = new Map();
  for (const activity of activities) {
    const input = buildClassificationInput(activity);
    if (!groups.has(input)) groups.set(input, []);
    groups.get(input).push(activity.id);
  }

  const judgements = new Map();
  const unjudged = [];
  for (const [input, ids] of groups) {
    const saved = await cacheStore.read(buildJudgementKey(input));
    if (saved) ids.forEach(id => judgements.set(id, saved));
    else unjudged.push([input, ids]);
  }
  if (!decisionClient) return judgements;

  async function judge([input, ids]) {
    try {
      const judgement = readJudgement(await decisionClient.createDecision({ input, questions: QUESTIONS }));
      if (!judgement) throw new Error('response has no session type probabilities');
      await cacheStore.write(buildJudgementKey(input), judgement);
      ids.forEach(id => judgements.set(id, judgement));
    } catch (err) {
      logger.warn(`[Session Type Judge] Could not judge ${ids[0]}: ${err.message}`);
    }
  }

  for (let start = 0; start < unjudged.length && !decisionClient.isCircuitOpen?.(); start += concurrency) {
    await Promise.all(unjudged.slice(start, start + concurrency).map(judge));
  }
  await cacheStore.flush?.();
  return judgements;
}
