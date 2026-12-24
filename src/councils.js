/**
 * Greater Perth Councils
 * The local governments that publish Activities or appear in Organizer names, with their
 * official website hosts. A council shares its place name with many clubs, so it is only ever
 * identified by its full name ("City of Swan"), never by the place alone.
 */

import { slugify } from './slug.js';
import { isUrlOnHost } from './url-utils.js';

const COUNCILS = Object.freeze([
  ['City of Armadale', 'armadale.wa.gov.au'],
  ['Town of Bassendean', 'bassendean.wa.gov.au'],
  ['City of Bayswater', 'bayswater.wa.gov.au'],
  ['City of Belmont', 'belmont.wa.gov.au'],
  ['Town of Cambridge', 'cambridge.wa.gov.au'],
  ['City of Canning', 'canning.wa.gov.au'],
  ['Town of Claremont', 'claremont.wa.gov.au'],
  ['City of Cockburn', 'cockburn.wa.gov.au'],
  ['Town of Cottesloe', 'cottesloe.wa.gov.au'],
  ['Town of East Fremantle', 'eastfremantle.wa.gov.au'],
  ['City of Fremantle', 'fremantle.wa.gov.au'],
  ['City of Gosnells', 'gosnells.wa.gov.au'],
  ['City of Joondalup', 'joondalup.wa.gov.au'],
  ['City of Kalamunda', 'kalamunda.wa.gov.au'],
  ['City of Kwinana', 'kwinana.wa.gov.au'],
  ['City of Mandurah', 'mandurah.wa.gov.au'],
  ['City of Melville', 'melvillecity.com.au'],
  ['Town of Mosman Park', 'mosmanpark.wa.gov.au'],
  ['Shire of Mundaring', 'mundaring.wa.gov.au'],
  ['City of Nedlands', 'nedlands.wa.gov.au'],
  ['Shire of Peppermint Grove', 'peppermintgrove.wa.gov.au'],
  ['City of Perth', 'perth.wa.gov.au'],
  ['City of Rockingham', 'rockingham.wa.gov.au'],
  ['Shire of Serpentine Jarrahdale', 'sjshire.wa.gov.au'],
  ['City of South Perth', 'southperth.wa.gov.au'],
  ['City of Stirling', 'stirling.wa.gov.au'],
  ['City of Subiaco', 'subiaco.wa.gov.au'],
  ['City of Swan', 'swan.wa.gov.au'],
  ['Town of Victoria Park', 'victoriapark.wa.gov.au'],
  ['City of Vincent', 'vincent.wa.gov.au'],
  ['City of Wanneroo', 'wanneroo.wa.gov.au']
].map(([name, host]) => Object.freeze({
  name,
  host,
  /** The slug its crawler uses as an Activity `source`. */
  source: slugify(name.replace(/^\w+ of /, ''))
})));

/**
 * @param {string} name
 * @returns {{ name: string, host: string, source: string } | null}
 */
export function findCouncilByName(name) {
  const slug = slugify(name).replace(/^the_/, '');
  return COUNCILS.find(council => slugify(council.name) === slug) ?? null;
}

/**
 * @param {string} url
 * @returns {{ name: string, host: string, source: string } | null}
 */
export function findCouncilByUrl(url) {
  return COUNCILS.find(council => isUrlOnHost(url, council.host)) ?? null;
}

/**
 * @param {string} source - An Activity `source`
 * @returns {{ name: string, host: string, source: string } | null}
 */
export function findCouncilBySource(source) {
  return COUNCILS.find(council => council.source === source) ?? null;
}
