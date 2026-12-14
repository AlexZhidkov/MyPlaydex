import { GEMINI_SERVICE_TIERS } from './gemini-flash-client.js';

function getCliFlagValue(args, flagName) {
  const prefix = `--${flagName}=`;
  const eqMatch = args.find(a => typeof a === 'string' && a.startsWith(prefix));
  if (eqMatch) {
    return eqMatch.slice(prefix.length).trim();
  }
  const idx = args.indexOf(`--${flagName}`);
  if (idx !== -1 && idx + 1 < args.length && typeof args[idx + 1] === 'string' && !args[idx + 1].startsWith('--')) {
    return args[idx + 1].trim();
  }
  return undefined;
}

/**
 * Parses optional Gemini Flex/timeout CLI flags for background crawler and review runners.
 * Only sets keys that were explicitly passed so environment defaults remain intact.
 *
 * @param {Array<string>} [argv=process.argv.slice(2)]
 * @returns {object}
 */
export function parseGeminiCliArgs(argv = process.argv.slice(2)) {
  const args = Array.isArray(argv) ? argv : [];
  const overrides = {};

  const rawTier = getCliFlagValue(args, 'gemini-tier');
  if (rawTier !== undefined) {
    const normalizedTier = rawTier.toLowerCase();
    if (GEMINI_SERVICE_TIERS.has(normalizedTier)) {
      overrides.serviceTier = normalizedTier;
    }
  }

  if (args.includes('--no-gemini-fallback-standard')) {
    overrides.fallbackToStandard = false;
  } else if (args.includes('--gemini-fallback-standard')) {
    overrides.fallbackToStandard = true;
  }

  const rawTimeout = getCliFlagValue(args, 'gemini-timeout-ms');
  if (rawTimeout !== undefined && rawTimeout !== '') {
    const parsedTimeout = Number(rawTimeout);
    if (Number.isFinite(parsedTimeout) && parsedTimeout >= 0) {
      overrides.timeoutMs = parsedTimeout;
    }
  }

  const rawMaxMarkdownChars = getCliFlagValue(args, 'gemini-max-markdown-chars');
  if (rawMaxMarkdownChars !== undefined && rawMaxMarkdownChars !== '') {
    const parsedMaxChars = Number(rawMaxMarkdownChars);
    if (Number.isFinite(parsedMaxChars) && parsedMaxChars > 0) {
      overrides.maxMarkdownChars = Math.floor(parsedMaxChars);
    }
  }

  return overrides;
}
