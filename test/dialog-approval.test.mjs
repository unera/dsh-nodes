/**
 * The `approver: dialog` channel: a question about wider access asked on ANOTHER device.
 *
 * These tests are the reason the channel may be released at all. It is a path that hands out
 * permissions, so "it works on my phone" is not an argument: the routing (which node's queue
 * holds the question), the ceiling, the offline address, the wait limit and every outcome the
 * device can report are checked here as facts.
 */
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'

import { Store } from '../lib/db.mjs'
import { Queue } from '../lib/queue.mjs'
import { createTools } from '../lib/tools.mjs'
import { createNodesServer } from '../lib/server.mjs'
import { handleAdmin } from '../lib/admin-api.mjs'

const CONFIG = {
  routePrefix: '/dsh-nodes',
  aliveTimeoutSeconds: 60,
  maxPendingEnroll: 50,
  maxBodyBytes: 65536,
  approvalTtlSeconds: 600,
  approvalWaitSeconds: 600,
}

let dir
let store
let queue
let server
let base

before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'dsh-nodes-dialog-'))
  store = new Store(join(dir, 'nodes.sqlite'))
  const epoch = store.bumpEpoch()
  queue = new Queue({ epoch, defaultTimeout: 5, maxBatch: 5, maxQueue: 100, commandTtl: 300 })
  const handler = createNodesServer({ store, queue, config: CONFIG, adminToken: 'test-admin-token' })
  server = createServer((req, res) => handler.handle(req, res))
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  base = `http://127.0.0.1:${server.address().port}/dsh-nodes`
})

after(() => {
  server?.close()
  store?.close()
  rmSync(dir, { recursive: true, force: true })
})

function admin (path, options = {}) {
  const method = options.method ?? 'GET'
  const body = options.body ? JSON.parse(options.body) : {}
  return handleAdmin({ store, queue, config: CONFIG, prefix: '/dsh-nodes', origin: 'https://example' }, method, path, body)
}

let created = 0
/** A node with one `bash` API; `online: false` leaves it never seen, which is exactly offline. */
async function makeNode (name, { online = true } = {}) {
  created += 1
  const answer = await admin('/nodes', { method: 'POST', body: JSON.stringify({ name: `${name}-${created}` }) })
  const id = answer.body.node.id
  const token = answer.body.token
  const announced = store.announce(id, [
    { name: 'bash', version: '9', methods: [{ method: 'exec', args: { type: 'object' } }] },
  ])
  if (online) store.touch(id)
  return { id, token, api: announced.apis[0], name: store.node(id).name }
}

function tools () {
  return createTools({
    store,
    queue,
    config: CONFIG,
    epoch: queue.epoch,
    sandboxFor: () => ({ mode: 'workspace-write' }),
  })
}

function call () {
  return tools().find((tool) => tool.name === 'nodes_call')
}

/** Take whatever the node has been issued, waiting a little: issuing is asynchronous. */
async function takeCommand (nodeId) {
  for (let i = 0; i < 200; i++) {
    const taken = queue.take(nodeId, { limit: 5 })
    if (taken.commands.length) return taken.commands
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  return []
}

/** The device answers a command the way a client does: one result, one verdict. */
async function answer (token, seq, payload) {
  const body = payload === null
    ? { ok: false, code: 'approve_failed', message: 'инструмент апрува не сработал' }
    : { ok: true, results: [{ type: 'text', text: JSON.stringify(payload) }] }
  return fetch(`${base}/v1/commands/${seq}/result`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
}

/** A worker whose questions go to `approver`, asking for `full` from a `rw` start. */
async function dialogPair ({ onlineApprover = true } = {}) {
  const worker = await makeNode('worker', {})
  const approver = await makeNode('phone', { online: onlineApprover })
  store.updateNode(worker.id, {
    base: 'rw',
    access: 'danger-full-access',
    approver: 'dialog',
    approver_node: approver.id,
    allow_escalation: 1,
  })
  return { worker, approver }
}

test('the question goes to the approver device, with args.for naming the requester', async () => {
  const { worker, approver } = await dialogPair()
  const running = call().execute({
    node: worker.id,
    api: worker.api,
    method: 'exec',
    data: { command: 'id' },
    sandbox: 'danger-full-access',
    sandboxStrict: true,
    approveTimeout: 5,
  }, {})

  const asked = await takeCommand(approver.id)
  assert.equal(asked.length, 1, 'вопрос должен уйти на устройство-апрувер')
  assert.equal(asked[0].method, '#INTERNAL.APPROVE')
  assert.equal(asked[0].api, -1, 'вопрос — служебная команда, а не метод API')
  assert.equal(asked[0].args.for.node, worker.id, 'в args.for — id того, кто просит')
  assert.equal(asked[0].args.for.name, worker.name, 'и его имя, которым его зовёт человек')
  assert.deepEqual(queue.take(worker.id, { limit: 5 }).commands, [], 'у исполнителя вопроса быть не должно')

  // consent: the same command comes back to the worker, marked as approved
  await answer(approver.token, asked[0].seq, { approved: true, outcome: 'allow' })
  const exec = await takeCommand(worker.id)
  assert.equal(exec.length, 1, 'после согласия команда уходит исполнителю')
  assert.equal(exec[0].approved, asked[0].args.id, 'повтор помечен тем же согласием')
  assert.equal(exec[0].sandbox.mode, 'full', 'режим в конверте — короткое имя')
  await answer(worker.token, exec[0].seq, { code: 0 })

  const outcome = await running
  assert.equal(outcome.status, 'ok', 'модель получает результат исполненной команды')
})

test('an offline approver device is a refusal at once, with nothing queued', async () => {
  const { worker, approver } = await dialogPair({ onlineApprover: false })
  const outcome = await call().execute({
    node: worker.id,
    api: worker.api,
    method: 'exec',
    data: { command: 'id' },
    sandbox: 'danger-full-access',
    sandboxStrict: true,
  }, {})

  assert.equal(outcome.code, 'sandbox_denied')
  assert.match(outcome.message, /offline/)
  assert.deepEqual(queue.take(approver.id, { limit: 5 }).commands, [], 'вопрос не ставится в очередь офлайн-устройства')
})

test('no address means the device itself, which is local', async () => {
  const worker = await makeNode('worker-noaddr')
  // the address is a REDIRECTION: an empty one points at the node, and that is `local`
  store.updateNode(worker.id, { base: 'rw', access: 'danger-full-access', approver: 'local', allow_escalation: 1 })
  const running = call().execute({
    node: worker.id,
    api: worker.api,
    method: 'exec',
    data: { command: 'id' },
    sandbox: 'danger-full-access',
    sandboxStrict: true,
    approveTimeout: 5,
  }, {})

  const asked = await takeCommand(worker.id)
  assert.equal(asked.length, 1, 'вопрос без адреса задаётся самому устройству')
  assert.equal(asked[0].method, '#INTERNAL.APPROVE')
  await answer(worker.token, asked[0].seq, { approved: false, outcome: 'deny' })
  const outcome = await running
  assert.equal(outcome.code, 'sandbox_denied')
  assert.match(outcome.message, /Пользователь отказал/)
})

test('approveTimeout bounds the wait and takes the question back from the device', async () => {
  const { worker, approver } = await dialogPair()
  const started = Date.now()
  const running = call().execute({
    node: worker.id,
    api: worker.api,
    method: 'exec',
    data: { command: 'id' },
    sandbox: 'danger-full-access',
    sandboxStrict: true,
    approveTimeout: 1,
  }, {})

  const asked = await takeCommand(approver.id)
  assert.equal(asked.length, 1)
  const outcome = await running
  const spent = Date.now() - started

  assert.equal(outcome.code, 'sandbox_denied')
  assert.match(outcome.message, /не ответил за 1 с/, 'текст называет и причину, и срок')
  assert.ok(spent < 5000, `ожидание должно кончиться на своём сроке, а не на сутках: ${spent}мс`)
  // the question is taken back from the device — by a cancel that goes to the queue WHICH
  // HOLDS it, not to the queue of the node that runs the command
  const left = queue.take(approver.id, { limit: 5 }).commands
  assert.equal(left.length, 1, 'устройству уходит снятие вопроса')
  assert.equal(left[0].method, '#INTERNAL.CANCEL', 'именно снятие, а не что-то ещё')
  assert.equal(left[0].args.seq, asked[0].seq, 'снимается тот самый вопрос')
})

test('every outcome the device can report has its own words', async () => {
  const cases = [
    [{ approved: false, outcome: 'deny' }, /Пользователь отказал/],
    [{ approved: false, outcome: 'closed' }, /закрыл вопрос/],
    [{ approved: false, outcome: 'timeout' }, /не ответил за 5 с/],
    [{ approved: false, outcome: 'cancelled' }, /Вопрос снят/],
    [{}, /не разобран/],
    [null, /не разобран/],
  ]
  for (const [payload, expected] of cases) {
    const { worker, approver } = await dialogPair()
    const running = call().execute({
      node: worker.id,
      api: worker.api,
      method: 'exec',
      data: { command: 'id' },
      sandbox: 'danger-full-access',
      sandboxStrict: true,
      approveTimeout: 5,
    }, {})
    const asked = await takeCommand(approver.id)
    assert.equal(asked.length, 1)
    await answer(approver.token, asked[0].seq, payload)
    const outcome = await running
    assert.equal(outcome.code, 'sandbox_denied', `исход ${JSON.stringify(payload)} должен быть отказом`)
    assert.match(outcome.message, expected, `исход ${JSON.stringify(payload)}`)
  }
})

test('a client that only knows approved keeps working', async () => {
  const { worker, approver } = await dialogPair()
  const running = call().execute({
    node: worker.id,
    api: worker.api,
    method: 'exec',
    data: { command: 'id' },
    sandbox: 'danger-full-access',
    sandboxStrict: true,
    approveTimeout: 5,
  }, {})
  const asked = await takeCommand(approver.id)
  await answer(approver.token, asked[0].seq, { approved: true })

  const exec = await takeCommand(worker.id)
  assert.equal(exec.length, 1, 'старый формат ответа тоже даёт согласие')
  await answer(worker.token, exec[0].seq, { code: 0 })
  const outcome = await running
  assert.equal(outcome.status, 'ok')
})


test('dsh-node pointed at itself is local, not a remote device', async () => {
  const worker = await makeNode('worker-self')
  const approver = await makeNode('phone-self')
  // the address is the node itself: the question must stay here, and no offline check of
  // "another device" may refuse it
  store.updateNode(worker.id, {
    base: 'rw',
    access: 'danger-full-access',
    approver: 'dsh-node',
    approver_node: worker.id,
    allow_escalation: 1,
  })
  const running = call().execute({
    node: worker.id,
    api: worker.api,
    method: 'exec',
    data: { command: 'id' },
    sandbox: 'danger-full-access',
    sandboxStrict: true,
    approveTimeout: 5,
  }, {})

  const asked = await takeCommand(worker.id)
  assert.equal(asked.length, 1, 'вопрос задаётся на самом узле')
  assert.equal(asked[0].method, '#INTERNAL.APPROVE')
  assert.equal(asked[0].args.for.node, worker.id)
  assert.deepEqual(queue.take(approver.id, { limit: 5 }).commands, [], 'на другие устройства ничего не уходит')

  await answer(worker.token, asked[0].seq, { approved: true, outcome: 'allow' })
  const exec = await takeCommand(worker.id)
  await answer(worker.token, exec[0].seq, { code: 0 })
  const outcome = await running
  assert.equal(outcome.status, 'ok')
})

test('an announcement may fill the address, the panel overrides it', async () => {
  const worker = await makeNode('worker-announce')
  const first = await makeNode('phone-first')
  const second = await makeNode('phone-second')

  // the panel is empty: the address the client suggests is taken
  await fetch(`${base}/v1/announce`, {
    method: 'PUT',
    headers: { authorization: `Bearer ${worker.token}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      apis: [{ name: 'bash', version: '9', methods: [{ method: 'exec', args: { type: 'object' } }] }],
      epoch: null,
      approver: 'dsh-node',
      approverNodeId: first.id,
    }),
  })
  assert.equal(store.node(worker.id).approver_node, first.id, 'объявление заполняет пустое поле')

  // the owner has the last word: a different address in the panel is not replaced
  store.updateNode(worker.id, { approver_node: second.id })
  await fetch(`${base}/v1/announce`, {
    method: 'PUT',
    headers: { authorization: `Bearer ${worker.token}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      apis: [{ name: 'bash', version: '9', methods: [{ method: 'exec', args: { type: 'object' } }] }],
      epoch: null,
      approver: 'dsh-node',
      approverNodeId: first.id,
    }),
  })
  assert.equal(store.node(worker.id).approver_node, second.id, 'панель главнее объявления')
})

test('an address that names a missing node is refused', async () => {
  const worker = await makeNode('worker-ghost')
  store.updateNode(worker.id, {
    base: 'rw',
    access: 'danger-full-access',
    approver: 'dsh-node',
    approver_node: 99999,
    allow_escalation: 1,
  })
  const outcome = await call().execute({
    node: worker.id,
    api: worker.api,
    method: 'exec',
    data: { command: 'id' },
    sandbox: 'danger-full-access',
    sandboxStrict: true,
  }, {})
  assert.equal(outcome.code, 'sandbox_denied')
  assert.match(outcome.message, /такого узла нет/)
})


test('the channel comes from the device, the address stays where the owner put it', async () => {
  const worker = await makeNode('worker-channel')
  const phone = await makeNode('phone-channel')
  store.updateNode(worker.id, { approver_node: phone.id, approver: 'none' })

  // the client says what it can do ("ask me here"), and that is the channel
  await fetch(`${base}/v1/announce`, {
    method: 'PUT',
    headers: { authorization: `Bearer ${worker.token}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      apis: [{ name: 'bash', version: '9', methods: [{ method: 'exec', args: { type: 'object' } }] }],
      epoch: null,
      approver: 'local',
      allowEscalation: true,
    }),
  })
  assert.equal(store.node(worker.id).approver, 'local', 'канал берётся из объявления устройства')
  assert.equal(store.node(worker.id).approver_node, phone.id, 'а адрес перенаправления объявление не двигает')

  // and the question still goes to the phone the panel names
  store.updateNode(worker.id, { base: 'rw', access: 'danger-full-access', allow_escalation: 1 })
  const running = call().execute({
    node: worker.id,
    api: worker.api,
    method: 'exec',
    data: { command: 'id' },
    sandbox: 'danger-full-access',
    sandboxStrict: true,
    approveTimeout: 5,
  }, {})
  const asked = await takeCommand(phone.id)
  assert.equal(asked.length, 1, 'вопрос уходит устройству из панели')
  await answer(phone.token, asked[0].seq, { approved: false, outcome: 'deny' })
  const outcome = await running
  assert.equal(outcome.code, 'sandbox_denied')
})


test('the question carries the session and the turn for the device to remember', async () => {
  const { worker, approver } = await dialogPair()
  const running = call().execute({
    node: worker.id,
    api: worker.api,
    method: 'exec',
    data: { command: 'id' },
    sandbox: 'danger-full-access',
    sandboxStrict: true,
    approveTimeout: 5,
  }, {})

  const asked = await takeCommand(approver.id)
  const hidden = asked[0].args.hidden
  assert.ok(hidden, 'у вопроса есть скрытая часть для устройства')
  assert.equal(hidden.node.id, worker.id, 'чей вопрос — по id')
  assert.equal(hidden.node.name, worker.name, 'и по имени, которым его зовут')
  assert.equal(hidden.mode, 'full')
  // the session and the turn are what a grant is keyed by; both may be absent in a bare test,
  // but the fields must exist so the device never has to guess their names
  assert.ok('session' in hidden, 'поле session присутствует')
  assert.ok('turn' in hidden, 'поле turn присутствует')

  await answer(approver.token, asked[0].seq, { approved: false, outcome: 'deny' })
  await running
})


test('the answering device decides who may ask it', async () => {
  const { worker, approver } = await dialogPair()
  // the list is a promise of the device that SHOWS questions; `[]` means nobody
  const { updateNode } = await import('../lib/admin-api.mjs')

  const refused = updateNode({ store, queue, config: CONFIG }, approver.id, { acceptFrom: [] })
  assert.equal(refused.status, 200, 'пустой список — законная настройка')
  const outcome = await call().execute({
    node: worker.id,
    api: worker.api,
    method: 'exec',
    data: { command: 'id' },
    sandbox: 'danger-full-access',
    sandboxStrict: true,
    approveTimeout: 5,
  }, {})
  assert.equal(outcome.code, 'sandbox_denied')
  assert.match(outcome.message, /не принимает вопросы/)
  assert.deepEqual(queue.take(approver.id, { limit: 5 }).commands, [], 'и в очередь ничего не кладётся')

  // the asking node is named: the question is allowed again
  const allowed = updateNode({ store, queue, config: CONFIG }, approver.id, { acceptFrom: [worker.id] })
  assert.equal(allowed.status, 200)
  const running = call().execute({
    node: worker.id,
    api: worker.api,
    method: 'exec',
    data: { command: 'id' },
    sandbox: 'danger-full-access',
    sandboxStrict: true,
    approveTimeout: 5,
  }, {})
  const asked = await takeCommand(approver.id)
  assert.equal(asked.length, 1, 'названный узел спрашивает как обычно')
  await answer(approver.token, asked[0].seq, { approved: false, outcome: 'deny' })
  await running
})

test('a node that is not in the list is refused, and an unknown id is rejected', async () => {
  const { worker, approver } = await dialogPair()
  const stranger = await makeNode('stranger')
  const { updateNode } = await import('../lib/admin-api.mjs')

  const bad = updateNode({ store, queue, config: CONFIG }, approver.id, { acceptFrom: [99999] })
  assert.equal(bad.status, 400, 'несуществующий узел в списке — ошибка настройки')

  updateNode({ store, queue, config: CONFIG }, approver.id, { acceptFrom: [stranger.id] })
  const outcome = await call().execute({
    node: worker.id,
    api: worker.api,
    method: 'exec',
    data: { command: 'id' },
    sandbox: 'danger-full-access',
    sandboxStrict: true,
  }, {})
  assert.equal(outcome.code, 'sandbox_denied')
  assert.match(outcome.message, /не принимает вопросы/)
})


test('a node asking itself ignores acceptFrom: the list is about guests', async () => {
  const { worker } = await dialogPair()
  const { updateNode } = await import('../lib/admin-api.mjs')
  // the device accepts nobody as a guest, and still asks its own owner:
  // an empty list must not switch off the owner's own escalation
  updateNode({ store, queue, config: CONFIG }, worker.id, {
    approver: 'dsh-node',
    approverNode: worker.id,
    acceptFrom: [],
  })
  const running = call().execute({
    node: worker.id,
    api: worker.api,
    method: 'exec',
    data: { command: 'id' },
    sandbox: 'danger-full-access',
    sandboxStrict: true,
    approveTimeout: 5,
  }, {})
  const asked = await takeCommand(worker.id)
  assert.equal(asked.length, 1, 'свой вопрос всё равно доходит до устройства')
  await answer(worker.token, asked[0].seq, { approved: false, outcome: 'deny' })
  const outcome = await running
  assert.match(outcome.message, /отказал|Пользователь/, 'ответ устройства, а не отказ по списку')
})

test('a broken acceptFrom closes the door instead of opening it', async () => {
  const { parseAcceptFrom } = await import('../lib/admin-api.mjs')
  assert.equal(parseAcceptFrom(null), null, 'отсутствие настройки — «все» (старое поведение)')
  assert.deepEqual(parseAcceptFrom(''), null)
  assert.deepEqual(parseAcceptFrom('не json'), [], 'битое значение — «никто»')
  assert.deepEqual(parseAcceptFrom('{"a":1}'), [], 'не массив — «никто»')
  assert.deepEqual(parseAcceptFrom('[1,2]'), [1, 2])
})

test('the ceiling is not widened by asking another device', async () => {
  const worker = await makeNode('worker-ceiling')
  const approver = await makeNode('phone-ceiling')
  // the node may write inside its start mode only: `full` is above the ceiling
  store.updateNode(worker.id, {
    base: 'rw',
    access: 'workspace-write',
    approver: 'dialog',
    approver_node: approver.id,
    allow_escalation: 1,
  })
  const outcome = await call().execute({
    node: worker.id,
    api: worker.api,
    method: 'exec',
    data: { command: 'id' },
    sandbox: 'danger-full-access',
    sandboxStrict: true,
  }, {})

  assert.equal(outcome.code, 'sandbox_denied')
  assert.match(outcome.message, /потолок/)
  assert.deepEqual(queue.take(approver.id, { limit: 5 }).commands, [], 'о том, что выше потолка, не спрашивают вовсе')
})
