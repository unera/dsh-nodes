/**
 * dsh-nodes — сервер плагина: узлы объявляют API, модель зовёт их команды.
 *
 * Тонкая обёртка: вся логика в lib/. Здесь только конфиг, хранение, монтирование
 * маршрутов на webServer и тулы модели.
 *
 * @module @dr-co/dsh-nodes
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import z from '@deepseek-ai/schemastery'

// CommonJS-зависимость тянем синхронно: `apply` обязан быть синхронным
const require = createRequire(import.meta.url)

import { Store, newToken } from './lib/db.mjs'
import { Queue } from './lib/queue.mjs'
import { createNodesServer } from './lib/server.mjs'
import { createConnStats } from './lib/conn-stats.mjs'
import { ArgsError, checkArgs } from './lib/args.mjs'
import { createPresence } from './lib/ws.mjs'
import { renderAdmin } from './lib/admin.mjs'
import { AdminError, handleAdmin, handleAdminOp, readJsonBody } from './lib/admin-api.mjs'
import { PROMPT_TEXT, SECTION_NAME, SECTION_ORDER } from './lib/prompt.mjs'
import { createTools } from './lib/tools.mjs'
import { createNodeCaller } from './lib/call.mjs'
import { modeFromPolicy } from './lib/policy.mjs'

export const name = 'dsh-nodes'
// cordis: `inject` — это карта «имя сервиса → конфиг». К `ctx.<service>` можно
// обращаться только если сервис в ней объявлен, иначе
// `Error: cannot get property "connection" without inject` и плагин не поднимется.
// Каждый сервис, к которому обращаемся напрямую, обязан быть здесь: cordis
// бросает «cannot get property X without inject». На этом мы попадались трижды.
export const inject = {
  systemPrompt: null,
  tools: null,
  webServer: null,
  connection: null,
  sandboxPolicy: null,
  workingDirectory: null,
  // нужны, чтобы класть событие устройства в сессию и будить ход
  sessions: null,
  sessionController: null,
}

/** Конфиг плагина (план §10). */
export const Config = z.object({
  routePrefix: z.string().default('/dsh-nodes').description('Базовый путь API'),
  dataDir: z.string().description('Каталог состояния; по умолчанию $DSH_HOME/storages'),
  adminToken: z.string().description('Админ-токен; если пусто — генерируется в admin.token'),
  defaultTimeout: z.natural().default(60).description('Таймаут команды в секундах, если у узла нет своего'),
  commandTtl: z.natural().default(300).description('Сколько секунд невыданная команда ещё живёт'),
  maxBatch: z.natural().default(5).description('Сколько команд отдаётся за один запрос'),
  maxQueuePerNode: z.natural().default(100).description('Потолок незакрытых команд на узел'),
  // Only a JSON body is capped by this: announce, results, admin calls. A file transfer is
  // a stream — it goes to a file and is bounded by maxTransferBytes, never by this number.
  maxBodyBytes: z.natural().default(1048576).description('Потолок JSON-тела запроса (announce, результаты, админка); потоковые передачи файлов им не ограничены'),
  // The one knob for a transfer, whatever way it goes: a declared length is refused before
  // anything is written, a chunked stream is cut off as soon as it crosses the limit.
  maxTransferBytes: z.natural().default(536870912).description('Потолок одной передачи файла (upload-file/download-file), байт; на JSON-тело не влияет'),
  // A recording is seconds long, and this route is authorized by a device token alone: without its
  // own ceiling one leaked token could fill the disk with the general transfer limit.
  maxVoiceBytes: z.natural().default(16777216).description('Потолок одного голосового аплоада (type=voice), байт'),
  aliveTimeoutSeconds: z.natural().default(60).description('Сколько без обращений считать узел живым'),
  // Пинг по сокету включён по умолчанию: без него полумёртвое соединение
  // (сеть пропала, а TCP никто не закрыл) висит в присутствии как живое, и
  // команды уходят в пустоту до таймаута. 0 — отключить.
  wsPingSeconds: z.natural().default(30).description('Период пинга по сокету; 0 — не пинговать'),
  // каталоги на хосте DSH, куда разрешено копировать файлы с узлов; пусто —
  // `self` выключен, и это осознанное умолчание: иначе модель писала бы на хост
  selfRoots: z.array(z.string()).default([]).description('Каталоги хоста для self; пусто — self выключен'),
  approvalWaitSeconds: z.natural().default(600).description('Сколько модель ждёт ответа на вопрос; 0 — до отмены'),
  maxPendingEnroll: z.natural().default(50).description('Потолок списка заявок на регистрацию'),
  adminTokenFile: z.string().description('Где лежит сгенерированный админ-токен'),
})

/** Где живёт состояние, если каталог не задан явно. */
function resolveDataDir (config) {
  const home = process.env.DSH_HOME ?? join(process.env.HOME ?? '.', '.dsh')
  return config.dataDir ?? join(home, 'storages')
}


/**
 * Плагин.
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {object} config
 */
export function apply (ctx, config) {
  // Сначала — маршруты админки, и строго до первого await: cordis привязывает
  // регистрацию к текущему волокну, а после await оно уже не то, и маршруты
  // молча не появляются (панель получает 404). Сервис `connection` приходит
  // позже плагина, поэтому ждём его явно.
  console.log('[dsh-nodes] apply: старт, typeof ctx.inject =', typeof ctx?.inject, ', typeof ctx.effect =', typeof ctx?.effect)
  let store = null
  let queue = null
  let presence = null
  // live counters of the current connection: one instance for the socket, the HTTP side
  // and the admin panel, otherwise the panel would show numbers nobody increments
  const connStats = createConnStats()
  mountAdminRoutes({ ctx, config, getDeps: () => ({ store, queue, config, prefix: config.routePrefix, presence, connStats }) })

  const dir = resolveDataDir(config)
  mkdirSync(dir, { recursive: true })
  store = new Store(join(dir, 'dsh-nodes.sqlite'))
  const epoch = store.bumpEpoch()
  queue = new Queue({
    epoch,
    defaultTimeout: config.defaultTimeout,
    maxBatch: config.maxBatch,
    maxQueue: config.maxQueuePerNode,
    commandTtl: config.commandTtl,
  })
  // cordis: `ctx.logger(name)` — фабрика именованного логгера, не объект с уровнями
  let logger = null
  try {
    logger = typeof ctx.logger === 'function' ? ctx.logger('dsh-nodes') : ctx.logger ?? null
  } catch {
    logger = null
  }
  /**
   * Запись в журнал плагина.
   *
   * `ctx.logger` в некоторых сборках молчит (сервис есть, а вывода нет), и тогда
   * разрывы сокета и перезапуски узлов не видны вообще нигде. Поэтому пишем ещё
   * и в консоль — она уходит в journald с приоритетом, а молчащая диагностика
   * хуже её отсутствия.
   */
  const log = (level, message, extra) => {
    const text = extra === undefined ? message : `${message} ${JSON.stringify(extra)}`
    const write = logger?.[level] ?? logger?.info
    if (typeof write === 'function') {
      try {
        write.call(logger, text)
      } catch {}
    }
    const priority = { debug: 7, info: 6, warn: 4, error: 3 }[level] ?? 6
    try {
      process.stdout.write(`<${priority}>[dsh-nodes] ${text}\n`)
    } catch {}
  }
  log('info', `состояние: ${join(dir, 'dsh-nodes.sqlite')}, epoch ${epoch}`)

  // Присутствие по WebSocket. Пакет `ws` нужен только серверу; без него
  // плагин работает, но узлы считаются живыми по последнему HTTP-обращению.
  try {
    // `ws` — CommonJS, и берём его синхронно: `apply` не должен быть async,
    // иначе cordis уводит выполнение в чужое волокно и регистрации не видно.
    const { WebSocketServer } = require('ws')
    presence = createPresence({ WebSocketServer, prefix: config.routePrefix, store, queue, log, pingSeconds: config.wsPingSeconds ?? 0, connStats })
  } catch (error) {
    log('warn', `WebSocket недоступен (${error.message}); присутствие только по HTTP`)
  }

  // сервисы сессий нужны, чтобы класть события устройств и будить ход;
  // ctx.get — потому что в inject они объявлены, но могут отсутствовать
  const services = {
    sessions: ctx.sessions ?? null,
    sessionController: ctx.sessionController ?? null,
    // устройства шлют события, которые не должны превращаться в сообщение сессии
    // (например «хочу говорить») — их принимает подписчик в другом плагине
    emit: (event, payload) => ctx.emit(event, payload),
  }
  // результат служебной команды никто не ждёт: пишем в журнал, если не ok
  queue.setControlLog?.((nodeId, method, args, outcome) => {
    log('warn', 'control-failed', { node: nodeId, method, args, code: outcome?.code ?? null })
  })
  const server = createNodesServer({ store, queue, config, log, presence, services, connStats })

  const disposers = []
  const register = (route) => {
    const dispose = ctx.webServer.register(route)
    disposers.push(dispose)
  }
  ctx.effect(() => {
    // A node carries a Bearer token and has no DSH session: the web server's
    // default `required` admission would answer 401 before the node token is
    // ever read. The route below authenticates every request itself.
    register({ kind: 'prefix', path: config.routePrefix, auth: 'anonymous', handler: (req, res) => server.handle(req, res) })
    if (presence) {
      const disposeUpgrade = ctx.webServer.registerUpgrade({ path: presence.path, auth: 'anonymous', handler: presence.upgrade })
      disposers.push(disposeUpgrade)
    }
    return () => {
      for (const dispose of disposers.reverse()) {
        try {
          dispose?.()
        } catch {}
      }
    }
  })

  const sweep = setInterval(() => queue.sweep(), 30_000)
  if (typeof sweep.unref === 'function') sweep.unref()
  ctx.effect(() => () => clearInterval(sweep))
  if (presence) ctx.effect(() => () => presence.close())

  // ── секция системного промпта: как обращаться с узлами ───────────────────
  const systemPrompt = typeof ctx.get === 'function' ? ctx.get('systemPrompt') ?? null : ctx.systemPrompt ?? null
  if (systemPrompt && typeof systemPrompt.section === 'function') {
    try {
      const disposeSection = systemPrompt.section({ name: SECTION_NAME, order: SECTION_ORDER, text: PROMPT_TEXT })
      if (typeof ctx.effect === 'function') ctx.effect(() => disposeSection)
      else disposers.push(disposeSection)
    } catch (error) {
      log('warn', `секция промпта не зарегистрировалась: ${error.message}`)
    }
  } else {
    log('warn', 'systemPrompt недоступен: модель не получит инструкций про узлы')
  }

  // ── тулы модели (план §5) ────────────────────────────────────────────────
  const sandboxFor = (session) =>
    modeFromPolicy(
      ctx.sandboxPolicy ?? (typeof ctx.get === 'function' ? ctx.get('sandboxPolicy') : null),
      session,
      (message) => console.warn(`[dsh-nodes] ${message}`),
    )


  // управляющие команды (CANCEL) должны будить узел так же, как обычные:
  // иначе отмена ждёт, пока клиент проснётся сам
  queue.setNotify?.((nodeId) => presence?.notify(nodeId))

  const tools = createTools({
    store,
    queue,
    // громкий канал: правило, применённое к команде, которая его не выполнила,
    // должно быть видно в журнале, а не в догадках
    log,
    notify: (nodeId) => presence?.notify(nodeId),
    config,
    epoch,
    sandboxFor,
    // `ctx.approval` напрямую нельзя: сервис не объявлен в inject, cordis
    // бросит «cannot get property "approval" without inject». Через get — можно,
    // и в хосте без апрувов плагин остаётся живым.
    approval: typeof ctx.get === 'function' ? ctx.get('approval') : null,
    // сервис сессий: из него берётся заголовок беседы для вопроса о правах. Не объявлен в
    // inject, поэтому через get, и отсутствие сервиса — не ошибка (вопросе просто без темы)
    sessions: typeof ctx.get === 'function' ? ctx.get('sessions') : null,
    // presence по сокету знает точнее, чем время последней связи: растянутый пинг
    // молчит дольше aliveTimeoutSeconds, а канал при этом открыт
    presence,
    // каталог сессии: им пользуется копирование как умолчанием для `self`
    sessionDir: async (execution) => {
      try {
        return execution?.agent ? await ctx.workingDirectory.ensure(execution.agent, execution?.signal) : null
      } catch {
        return null
      }
    },
  })

  let unregister = []
  for (const tool of tools) {
    try {
      unregister.push(ctx.tools.register(tool))
    } catch (error) {
      log('warn', `не удалось зарегистрировать ${tool.name}: ${error.message}`)
    }
  }

  // ── сервис для других плагинов ───────────────────────────────────────────
  // Модель ходит в узлы инструментом; плагину нужен тот же путь без диалога
  // согласований, которого у него нет. Объявляем обычным объектом через
  // `reflect.provide`: framework-классы из плагина не импортируются (cordis не
  // резолвится из дерева профиля), а provide — ровно то, что делает внутри
  // конструктор Service.
  const caller = createNodeCaller({
    store,
    queue,
    notify: (nodeId) => presence?.notify(nodeId),
    config,
    caller: 'plugin',
    log,
    // presence по сокету знает точнее, чем время последней связи; без него решает last_seen
    online: (nodeId) => presence?.online?.(nodeId),
  })
  ctx.effect(() => ctx.reflect.provide('nodes', caller))
  ctx.effect(() => () => {
    for (const dispose of unregister) {
      try {
        dispose?.()
      } catch {}
    }
    unregister = []
    store.close()
  })
}

// ── рендер для модели ──────────────────────────────────────────────────────







/**
 * Зарегистрировать owner-гейтовые маршруты админки.
 *
 * Сервис `connection` лежит прямо на контексте плагина — так его берёт dsh-im
 * (`ctx.connection.fetch.register`), и регистрация идёт синхронно в activate.
 * Регистрация внутри `effect` до дела не доходит: маршрутов не появляется, а
 * панель получает 404.
 */
function mountAdminRoutes ({ ctx, config, getDeps }) {
  const mount = (connection) => {
    if (connection === null || typeof connection?.fetch?.register !== 'function') {
      console.warn('[dsh-nodes] connection без fetch.register(): админка не отдаётся')
      return
    }
    const json = (status, body) => new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
    })
    const depsOf = (request) => {
      const deps = getDeps()
      if (!deps.store) return null
      const origin = deps.config.publicUrl?.replace(/\/$/, '') ??
        `${request.headers.get('x-forwarded-proto')?.split(',')[0]?.trim() || 'https'}://${request.headers.get('x-forwarded-host') || request.headers.get('host')}`
      return { ...deps, origin }
    }

    const routes = [
      {
        path: '/api/dsh-nodes/admin',
        methods: ['GET'],
        run: async () => new Response(renderAdmin(), {
          status: 200,
          headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' },
        }),
        raw: true,
      },
      // все действия панели идут одной операцией: создать, переименовать,
      // удалить, выдать токен. Маршрута не было — панель получала 404
      { path: '/api/dsh-nodes/op', methods: ['POST'], run: (deps, body) => handleAdminOp(deps, body) },
      { path: '/api/dsh-nodes/nodes', methods: ['GET'], run: (deps) => handleAdmin(deps, 'GET', '/nodes', {}) },
      { path: '/api/dsh-nodes/catalog', methods: ['GET'], run: (deps) => handleAdmin(deps, 'GET', '/catalog', {}) },
      { path: '/api/dsh-nodes/pending', methods: ['GET'], run: (deps) => handleAdmin(deps, 'GET', '/pending', {}) },
      // аудит читает панель; без маршрута раздел молча пустой
      { path: '/api/dsh-nodes/audit', methods: ['GET'], run: (deps, body, url) => handleAdmin(deps, 'GET', `/audit${url?.search ?? ''}`, {}) },
      { path: '/api/dsh-nodes/settings', methods: ['GET'], run: (deps) => handleAdmin(deps, 'GET', '/settings', {}) },
    ]

    let count = 0
    for (const route of routes) {
      try {
        connection.fetch.register({
          path: route.path,
          methods: route.methods,
          // передача файлов идёт потоком: тело нельзя буферизовать в память
          requestBody: route.streaming ? 'streaming' : 'buffered',
          fetch: async (request) => {
            try {
              const deps = depsOf(request)
              if (!deps) return json(503, { code: 'starting', message: 'плагин ещё поднимается' })
              if (route.streaming) return route.run(deps, request)
              const body = request.method === 'POST' ? await readJsonBody(request, config.maxBodyBytes) : {}
              const result = await route.run(deps, body)
              return json(result.status, result.body)
            } catch (error) {
              // a refused body is the caller's mistake, not a broken plugin: 413/400, as on
              // the node routes
              if (error instanceof AdminError) return json(error.status, { code: error.code, message: error.message })
              return json(500, { code: 'internal', message: String(error?.message ?? error) })
            }
          },
        })
        count += 1
      } catch (error) {
        console.warn(`[dsh-nodes] маршрут ${route.path} ${route.methods.join('/')} не встал: ${error?.message ?? error}`)
      }
    }
    console.log(`[dsh-nodes] админ-маршрутов зарегистрировано: ${count}`)
  }

  const direct = ctx?.connection ?? null
  if (direct && typeof direct?.fetch?.register === 'function') {
    mount(direct)
    return
  }

  console.warn('[dsh-nodes] ctx.connection нет, ждём сервис через inject')
  if (typeof ctx?.inject !== 'function') return
  ctx.inject(['connection'], (connCtx) => {
    mount(connCtx?.connection ?? connCtx?.get?.('connection') ?? null)
  })
}
