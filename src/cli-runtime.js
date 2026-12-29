/**
 * Shared CLI Runtime & Bootstrap
 * Centralizes `.env` loading, uniform flag parsing (`--flag=value` and `--flag value`),
 * logger setup, `--no-llm`-aware Gemini Flash client creation, Firestore initialization,
 * and guaranteed `db.terminate()` cleanup across all CLI entrypoints.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { resolveCliLogger } from './crawler-reporter.js';
import { createFirestoreAdapter, initFirestoreFromEnv } from './firestore-adapter.js';
import { GEMINI_SERVICE_TIERS, createGeminiFlashClientFromEnv } from './gemini-flash-client.js';
import { createGeminiDecisionClientFromEnv } from './gemini-decision-client.js';
import { createGeminiRunBudget } from './gemini-run-budget.js';

/**
 * Loads environment variables from a `.env` file into `targetEnv` without overwriting
 * variables that are already set.
 *
 * @param {string} [envFilePath]
 * @param {object} [targetEnv=process.env]
 */
export async function loadDotEnv(envFilePath = path.resolve(process.cwd(), '.env'), targetEnv = process.env) {
  let content;
  try {
    content = await fs.readFile(envFilePath, 'utf8');
  } catch (err) {
    if (err?.code === 'ENOENT') {
      return;
    }
    throw err;
  }

  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) {
      continue;
    }

    const eqIndex = line.indexOf('=');
    if (eqIndex <= 0) {
      continue;
    }

    const key = line.slice(0, eqIndex).trim();
    if (!key) {
      continue;
    }

    let value = line.slice(eqIndex + 1).trim();
    if (
      value.length >= 2 &&
      ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))
    ) {
      value = value.slice(1, -1);
    }

    if (targetEnv[key] === undefined || targetEnv[key] === '') {
      targetEnv[key] = value;
    }
  }
}

/**
 * Reads a CLI flag value supporting both `--flag=value` (splitting on the first `=`)
 * and `--flag value`.
 *
 * @param {Array<string>} [argv=[]]
 * @param {string} flagName
 * @returns {string|undefined}
 */
export function getCliFlagValue(argv = [], flagName) {
  const args = Array.isArray(argv) ? argv : [];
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

function parsePositiveIntFlag(raw) {
  if (raw === undefined || raw === '') return undefined;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : undefined;
}

/**
 * Parses shared dry-run, Firestore, and Gemini CLI flags plus `GEMINI_MAX_MARKDOWN_CHARS`.
 *
 * @param {Array<string>} [argv=process.argv.slice(2)]
 * @param {object} [env=process.env]
 * @returns {object}
 */
export function parseSharedCliFlags(argv = process.argv.slice(2), env = process.env, { defaultDryRun = true } = {}) {
  const args = Array.isArray(argv) ? argv : [];
  const apply = args.includes('--apply') && !args.includes('--dry-run');
  const dryRun = defaultDryRun ? !apply : args.includes('--dry-run');
  const useAdc = args.includes('--use-adc');
  const project = getCliFlagValue(args, 'project') || undefined;
  const noLlm = args.includes('--no-llm');
  const model = getCliFlagValue(args, 'model') || undefined;

  const gemini = {};
  const rawTier = getCliFlagValue(args, 'gemini-tier');
  if (rawTier !== undefined) {
    const normalizedTier = rawTier.toLowerCase();
    if (GEMINI_SERVICE_TIERS.has(normalizedTier)) {
      gemini.serviceTier = normalizedTier;
    }
  }

  if (args.includes('--no-gemini-fallback-standard')) {
    gemini.fallbackToStandard = false;
  } else if (args.includes('--gemini-fallback-standard')) {
    gemini.fallbackToStandard = true;
  }

  const rawTimeout = getCliFlagValue(args, 'gemini-timeout-ms');
  if (rawTimeout !== undefined && rawTimeout !== '') {
    const parsedTimeout = Number(rawTimeout);
    if (Number.isFinite(parsedTimeout) && parsedTimeout >= 0) {
      gemini.timeoutMs = parsedTimeout;
    }
  }

  const cliMaxChars = parsePositiveIntFlag(getCliFlagValue(args, 'gemini-max-markdown-chars'));
  const envMaxChars = parsePositiveIntFlag(
    env?.GEMINI_MAX_MARKDOWN_CHARS !== undefined ? String(env.GEMINI_MAX_MARKDOWN_CHARS) : undefined
  );
  const maxMarkdownChars = cliMaxChars ?? envMaxChars;

  return {
    dryRun,
    apply,
    useAdc,
    project,
    noLlm,
    model,
    gemini,
    ...(maxMarkdownChars !== undefined ? { maxMarkdownChars } : {})
  };
}

/**
 * Creates a Gemini Flash client for a CLI run, consistently honoring `--no-llm`,
 * `--model`, `--gemini-*`, and `options.geminiClient` overrides.
 *
 * @param {object} [params={}]
 * @returns {object|null}
 */
export function createGeminiClientForCli({
  argv = [],
  env = process.env,
  options = {},
  logger = console,
  defaultModel,
  sharedFlags,
  runBudget
} = {}) {
  if (options.geminiClient !== undefined) {
    return options.geminiClient;
  }

  const shared = sharedFlags || parseSharedCliFlags(argv, env);
  if (shared.noLlm) {
    return null;
  }

  const resolvedModel = shared.model || defaultModel;
  return createGeminiFlashClientFromEnv(env, {
    ...shared.gemini,
    ...(resolvedModel ? { model: resolvedModel } : {}),
    runBudget,
    ...(options.fetchFn !== undefined ? { fetchFn: options.fetchFn } : {}),
    ...(options.sleepFn !== undefined ? { sleepFn: options.sleepFn } : {}),
    logger
  });
}

/**
 * Creates a `--no-llm`-aware Gemini Decisions API client (`gemini-decision-2`) for CLI entrypoints.
 *
 * @param {object} [params={}]
 * @returns {object|null}
 */
export function createGeminiDecisionClientForCli({
  argv = [],
  env = process.env,
  options = {},
  logger = console,
  sharedFlags,
  runBudget
} = {}) {
  if (options.decisionClient !== undefined) {
    return options.decisionClient;
  }

  const shared = sharedFlags || parseSharedCliFlags(argv, env);
  if (shared.noLlm) {
    return null;
  }

  return createGeminiDecisionClientFromEnv(env, {
    runBudget,
    ...(options.fetchFn !== undefined ? { fetchFn: options.fetchFn } : {}),
    ...(options.sleepFn !== undefined ? { sleepFn: options.sleepFn } : {}),
    logger
  });
}

/**
 * Runs a CLI handler with standardized `.env` loading, logger setup, shared flag parsing,
 * Firestore adapter initialization, `--no-llm`-aware Gemini client creation, and
 * guaranteed `db.terminate()` cleanup in `finally` for owned Firestore clients.
 *
 * @param {object} config
 * @param {Function} fn
 * @returns {Promise<*>}
 */
export async function withCliRuntime(
  {
    logFile,
    argv = process.argv.slice(2),
    env = process.env,
    options = {},
    needsFirestore = true,
    needsGemini = false,
    needsDecisionClassifier = false,
    defaultDryRun = true,
    defaultGeminiModel,
    terminateInjectedFirestore = false
  },
  fn
) {
  if (env === process.env || options.envFilePath) {
    await loadDotEnv(options.envFilePath, env);
  }

  const logger = resolveCliLogger(logFile, argv, options, env);
  const flags = parseSharedCliFlags(argv, env, { defaultDryRun });

  let firestoreEnv = null;
  let ownsFirestore = false;
  let adapter = options.adapter || null;
  let effectiveDryRun = flags.dryRun;

  const shouldInitFirestore = (
    typeof needsFirestore === 'function'
      ? needsFirestore({ argv, env, options, flags })
      : needsFirestore
  ) && !adapter;

  if (shouldInitFirestore) {
    if (options.firestoreEnv) {
      firestoreEnv = options.firestoreEnv;
    } else {
      const initFn = options.initFirestore || initFirestoreFromEnv;
      firestoreEnv = await initFn(env, {
        requireCredentials: !flags.dryRun && !flags.useAdc,
        useAdc: flags.useAdc,
        projectId: flags.project
      });
      ownsFirestore = true;
    }
    effectiveDryRun = flags.dryRun || Boolean(firestoreEnv?.dryRun);
    const createAdapterFn = options.createAdapter || createFirestoreAdapter;
    adapter = createAdapterFn({
      db: firestoreEnv.db,
      dryRun: effectiveDryRun
    });
  }

  const needsDecisions = needsGemini || needsDecisionClassifier || options.needsDecisionClassifier;
  const runBudget = needsDecisions && !flags.noLlm && typeof env?.GEMINI_API_KEY === 'string' && env.GEMINI_API_KEY.trim()
    ? createGeminiRunBudget(env.GEMINI_MAX_CALLS_PER_RUN, logger)
    : undefined;
  const geminiClient = needsGemini
    ? createGeminiClientForCli({
        argv,
        env,
        options,
        logger,
        defaultModel: defaultGeminiModel,
        runBudget,
        sharedFlags: flags
      })
    : null;

  const decisionClient = needsDecisions
    ? createGeminiDecisionClientForCli({
        argv,
        env,
        options,
        logger,
        runBudget,
        sharedFlags: flags
      })
    : null;

  try {
    return await fn({
      logger,
      firestoreEnv,
      adapter,
      effectiveDryRun,
      geminiClient,
      decisionClient,
      flags
    });
  } finally {
    if (ownsFirestore) {
      await firestoreEnv?.db?.terminate?.();
    } else if (terminateInjectedFirestore) {
      await (firestoreEnv || options.firestoreEnv)?.db?.terminate?.();
    }
    if (runBudget) logger?.log?.(`[Gemini usage] ${JSON.stringify(runBudget.snapshot())}`);
  }
}
