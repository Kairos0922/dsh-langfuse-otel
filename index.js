/**
 * dsh-langfuse-otel — Host entry of the Langfuse trace exporter.
 *
 * The pure mapping, transport, and capture code lives in `./core.js` so it can
 * be tested with plain Node.js; this entry only declares the editable Config
 * fields and wires the core runtime into Cordis.
 *
 * @module dsh-langfuse-otel
 */

import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { createCapture, createExporter, createRuntime } from './core.js'

/** Langfuse environment names accepted by its ingestion API. */
const DEFAULT_ENVIRONMENT = 'development'

/**
 * Load schemastery from the running DSH installation. A profile-installed
 * bundle cannot resolve DSH's shipped packages through Node's default
 * resolver, so try the bundle's own resolver first and then the known
 * installation anchors. A missing schema only disables the settings page; the
 * exporter still runs from environment variables.
 */
function loadSchemastery() {
  const self = createRequire(import.meta.url)
  try {
    return self('@deepseek-ai/schemastery')
  } catch {
    // Fall through to the installation anchors.
  }
  const anchors = []
  if (typeof process.env.DSH_INSTALL_DIR === 'string' && process.env.DSH_INSTALL_DIR !== '') {
    anchors.push(join(process.env.DSH_INSTALL_DIR, 'package.json'))
  }
  for (const bundle of ['app.asar', 'app']) {
    anchors.push(join(dirname(process.execPath), '..', 'Resources', bundle, 'dsh', 'package.json'))
  }
  if (typeof process.resourcesPath === 'string' && process.resourcesPath !== '') {
    anchors.push(join(process.resourcesPath, 'app.asar', 'dsh', 'package.json'))
  }
  for (const anchor of anchors) {
    try {
      return createRequire(anchor)('@deepseek-ai/schemastery')
    } catch {
      // Try the next anchor.
    }
  }
  return undefined
}

const schemastery = loadSchemastery()

/**
 * Connection settings, editable without a restart from the bundle's page in
 * Plugins. Empty fields fall back to the standard LANGFUSE_PUBLIC_KEY,
 * LANGFUSE_SECRET_KEY, LANGFUSE_BASE_URL, or LANGFUSE_HOST environment
 * variables, so headless deployments need no settings document.
 */
export const Config = schemastery === undefined ? undefined : schemastery.object({
  /** Master switch; false stops buffering and exporting. */
  enabled: schemastery.boolean().default(true).volatile(),
  /** Langfuse origin, such as https://cloud.langfuse.com or http://localhost:3000. */
  baseUrl: schemastery.string().volatile(),
  /** Langfuse project public key (pk-lf-...). */
  publicKey: schemastery.string().volatile(),
  /** Langfuse project secret key (sk-lf-...); write-only in the settings page. */
  secretKey: schemastery.string().role('secret').volatile(),
  /** Langfuse environment name, matching ^(?!langfuse)[a-z0-9-_]+$. */
  environment: schemastery.string().default(DEFAULT_ENVIRONMENT).volatile(),
})

/**
 * Mount the exporter. Connection settings are read live, so edits from the
 * bundle settings page apply without a restart.
 * @param ctx - Cordis context.
 * @param config - pointer to the volatile Config fields.
 */
export function apply(ctx, config) {
  const logger = ctx.logger
  if (Config === undefined) logger.warn('langfuse: schemastery was not found; the settings page is unavailable and only LANGFUSE_* environment variables apply')
  const hasSettings = ctx.get('settings') !== undefined
  const runtime = createRuntime(config, hasSettings)
  const exporter = createExporter(runtime, logger)
  const capture = createCapture(runtime, spans => exporter.enqueue(spans), logger)
  ctx.on('session/event', (session, event) => capture.onEvent(session, event))
  ctx.on('session/disposed', session => capture.onDispose(session))
  ctx.effect(() => () => {
    capture.dispose()
    void exporter.drain()
    exporter.stop()
  }, 'langfuse-trace.exporter')
  const connection = runtime.connection()
  if (connection.ok) {
    logger.info(`langfuse: exporting DSH traces to ${connection.baseUrl} (env=${runtime.environment})`)
  } else if (connection.reason === 'missing-keys') {
    logger.info(hasSettings
      ? 'langfuse: set the connection in Plugins → Langfuse traces, or export LANGFUSE_PUBLIC_KEY / LANGFUSE_SECRET_KEY'
      : 'langfuse: export LANGFUSE_PUBLIC_KEY / LANGFUSE_SECRET_KEY (optionally LANGFUSE_BASE_URL or LANGFUSE_HOST) before launching this headless process')
  } else if (connection.reason === 'invalid-url') {
    logger.warn('langfuse: LANGFUSE_BASE_URL / LANGFUSE_HOST is not a valid http(s) URL; traces will not be sent')
  } else {
    logger.info('langfuse: trace export is disabled')
  }
}

/** Internal shapes re-exported for tests that import the entry. */
export { createCapture, createExporter, createRuntime, resolveConnection } from './core.js'
