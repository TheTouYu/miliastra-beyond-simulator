import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createStudio } from '../index.js'
import { normalizeCase } from '../autotest/format.js'
import { evaluateAssert } from '../autotest/assert.js'

test('play records pointer history and saves a reusable autotest case', () => {
  const studio = createStudio()
  studio.patch({
    op: 'addScript',
    controlId: 'n1',
    controlAsset: 'server-control-template',
    path: 'main',
    source: `
function OnStart()
  script.object.showCursor = true
  local button = script.object:FindChild("预设按钮")
  button:AddCursorEventListener(Enum.CursorEventType.CursorClick, function()
    print("autotest-click")
  end)
end
`,
  })
  studio.playStart()
  studio.playPointer('click', 800, 450)
  const history = studio.playHistory()
  assert.ok(history.events.some((row) => row.kind === 'pointer' && row.payload.type === 'click'))
  const spec = studio.playSaveCase({
    name: 'click-button',
    asserts: [{ kind: 'log', contains: 'autotest-click' }],
  })
  assert.equal(spec.format, 'qxqy-autotest')
  assert.equal(spec.version, 1)
  assert.ok(spec.events.length >= 1)
  studio.playStop()
})

test('server setVar reaches Lua handlers and SendSignal is recorded inbound', () => {
  const studio = createStudio()
  studio.patch({
    op: 'addScript',
    controlId: 'n1',
    controlAsset: 'server-control-template',
    path: 'main',
    source: `
function OnStart()
  script:RegisterCustomVariableChangedHandler(Enum.CustomVariableEntityType.PlayerSelf, "Gold", function(entityType, varName)
    print("gold", game.GetGlobalCustomVariableValue(entityType, varName))
  end)
  script:RegisterServerSignalHandler("Battle_OnReward", function(signalName, params)
    print("reward", params[1])
  end)
  local sig = game.ServerSignal("Battle_ReportKill")
  sig:AddInt(3)
  sig:SendSignal()
end
`,
  })
  const started = studio.playStart()
  assert.ok(started.server.inbound.some((row) => row.name === 'Battle_ReportKill' && row.values[0] === 3))
  studio.playServerSet('PlayerSelf', 'Gold', 42)
  const afterSet = studio.playGet()
  assert.equal(afterSet.server.vars.PlayerSelf.Gold.value, 42)
  assert.ok(afterSet.serverVars.some((row) => row.entityType === 'PlayerSelf' && row.name === 'Gold' && row.value === 42))
  assert.deepEqual(studio.playServerGet().vars.map((row) => row.name).sort(), ['Gold'])
  assert.match(afterSet.logs.map((row) => row.text).join('\n'), /gold\t42/)
  assert.equal(afterSet.logs.every((row) => row.source === 'client'), true)
  studio.playServerGet('Level', 'Missing')
  const afterMissing = studio.playGet()
  assert.match(afterMissing.serverLogs.map((row) => row.text).join('\n'), /returning nil \(simulator policy\)/)
  assert.doesNotMatch(afterMissing.logs.map((row) => row.text).join('\n'), /returning nil/)
  studio.playServerSend('Battle_OnReward', [7])
  const afterSend = studio.playGet()
  assert.match(afterSend.logs.map((row) => row.text).join('\n'), /reward\t7/)
  studio.playStop()
})

test('client signals emitted during OnUpdate use the current runtime frame time', () => {
  const studio = createStudio()
  studio.patch({
    op: 'addScript',
    controlId: 'n1',
    controlAsset: 'server-control-template',
    path: 'signal-clock',
    source: `
function OnStart() script:EnableUpdate(true) end
function OnUpdate()
  game.ServerSignal("FrameSignal"):SendSignal()
  script:EnableUpdate(false)
end
`,
  })
  studio.playStart()
  const after = studio.playStep(0.25)
  const signal = after.server.inbound.find((entry) => entry.name === 'FrameSignal')
  assert.equal(signal.time, 0.25)
  studio.playStop()
})

test('saved server logic reacts to a client signal with PlayerSelf/Level writes and a PlayerSelf response', () => {
  const studio = createStudio()
  const configured = studio.patch({
    op: 'setServerLogic',
    logic: {
      rules: [{
        id: 'earn-gold',
        signalName: 'EarnGold',
        actions: [
          { kind: 'setCustomVariable', entityType: 'PlayerSelf', name: 'Gold', value: { fromSignalParam: 0 } },
          { kind: 'setCustomVariable', entityType: 'Level', name: 'LastReward', value: 'gold' },
          {
            kind: 'sendClientScriptSignal', target: 'PlayerSelf', signalName: 'GoldChanged',
            params: [{ fromSignalParam: 0 }, 'ok'],
          },
        ],
      }],
    },
  })
  assert.equal(configured.serverLogic.rules[0].actions[2].target, 'PlayerSelf')
  studio.patch({
    op: 'addScript', controlId: 'n1', controlAsset: 'server-control-template', path: 'server-logic.lua', source: `
function OnStart()
  script:RegisterCustomVariableChangedHandler(Enum.CustomVariableEntityType.PlayerSelf, "Gold", function(entityType, name)
    print("gold", game.GetGlobalCustomVariableValue(entityType, name))
  end)
  script:RegisterServerSignalHandler("GoldChanged", function(name, params)
    print("ack", name, params[1], params[2])
  end)
  local signal = game.ServerSignal("EarnGold")
  signal:AddInt(7)
  signal:SendSignal()
end
`,
  })

  const snap = studio.playStart()
  assert.equal(snap.server.vars.PlayerSelf.Gold.value, 7)
  assert.equal(snap.server.vars.Level.LastReward.value, 'gold')
  assert.equal(snap.server.outbound[0].target, 'PlayerSelf')
  assert.match(snap.logs.map((row) => row.text).join('\n'), /gold\t7/)
  assert.match(snap.logs.map((row) => row.text).join('\n'), /ack\tGoldChanged\t7\tok/)

  const archive = JSON.parse(Buffer.from(studio.exportData('save').data, 'base64').toString('utf8'))
  assert.equal(archive.version, 4)
  const restored = createStudio(archive)
  assert.deepEqual(restored.get().serverLogic, configured.serverLogic)
  studio.playStop()
})

test('multiplayer play isolates PlayerSelf per seat and view switches client snapshot', () => {
  const studio = createStudio()
  studio.patch({
    op: 'setServerLogic',
    logic: {
      rules: [{
        id: 'earn',
        signalName: 'Earn',
        actions: [
          { kind: 'setCustomVariable', entityType: 'PlayerSelf', name: 'Gold', value: { fromSignalParam: 0 } },
          { kind: 'sendClientScriptSignal', target: 'PlayerSelf', signalName: 'Ack', params: [{ fromSignalParam: 0 }] },
        ],
      }],
    },
  })
  studio.patch({
    op: 'addScript',
    controlId: 'n1',
    controlAsset: 'server-control-template',
    path: 'seat.lua',
    source: `
function OnStart()
  script:RegisterCustomVariableChangedHandler(Enum.CustomVariableEntityType.PlayerSelf, "Gold", function(entityType, name)
    print("gold", game.GetGlobalCustomVariableValue(entityType, name))
  end)
  script:RegisterServerSignalHandler("Ack", function(name, params)
    print("ack", params[1])
  end)
end
`,
  })

  const started = studio.playStart({ playerCount: 2 })
  assert.equal(started.playerCount, 2)
  assert.equal(started.viewPlayerIndex, 1)
  assert.equal(started.players.length, 2)

  studio.playServerSet('PlayerSelf', 'Gold', 1)
  studio.playSetView(2)
  studio.playServerSet('PlayerSelf', 'Gold', 2)
  const asTwo = studio.playGet()
  assert.equal(asTwo.viewPlayerIndex, 2)
  assert.equal(asTwo.server.vars.PlayerSelf.Gold.value, 2)
  assert.equal(asTwo.server.vars.Player1.Gold.value, 1)
  assert.equal(asTwo.server.vars.Player2.Gold.value, 2)
  assert.match(asTwo.logs.map((row) => row.text).join('\n'), /gold\t2/)
  assert.doesNotMatch(asTwo.logs.map((row) => row.text).join('\n'), /gold\t1/)

  studio.playSetView(1)
  const asOne = studio.playGet()
  assert.equal(asOne.viewPlayerIndex, 1)
  assert.equal(asOne.server.vars.PlayerSelf.Gold.value, 1)
  assert.match(asOne.logs.map((row) => row.text).join('\n'), /gold\t1/)

  studio.playServerSend('Ping', ['all'], 'AllPlayers')
  studio.playStop()
})

test('replay of saved history plus JSON/lua asserts passes, and a failing assert keeps the snapshot', () => {
  const studio = createStudio()
  studio.patch({
    op: 'addScript',
    controlId: 'n1',
    controlAsset: 'server-control-template',
    path: 'main',
    source: `
function OnStart()
  script.object.showCursor = true
  local button = script.object:FindChild("预设按钮")
  button:AddCursorEventListener(Enum.CursorEventType.CursorClick, function()
    print("replay-hit")
  end)
end
`,
  })
  studio.playStart()
  studio.playPointer('click', 800, 450)
  const spec = studio.playSaveCase({
    name: 'replay-click',
    asserts: [
      { kind: 'log', contains: 'replay-hit' },
      { kind: 'tree', name: '预设按钮', exists: true },
      {
        kind: 'lua',
        source: `
if not query.logContains("replay-hit") then error("missing replay-hit") end
local button = query.control("预设按钮")
if button == nil then error("missing button") end
`,
      },
    ],
  })
  const report = studio.playRunCase(spec)
  assert.equal(report.passed, true)
  assert.equal(report.results.length, 3)
  assert.ok(report.results.every((row) => row.ok))

  const failed = studio.playRunCase({
    ...spec,
    asserts: [{ kind: 'log', contains: 'this-log-does-not-exist' }],
  })
  assert.equal(failed.passed, false)
  assert.equal(failed.failedAt, 0)
  assert.ok(Array.isArray(failed.snapshot.logs))
  studio.playStop()
})

test('queue shorthand and unknown assert kinds are rejected instead of silently passing', () => {
  const spec = normalizeCase([
    { do: 'start' },
    { do: 'pointer', type: 'click', x: 800, y: 450 },
    { do: 'step', dt: 0.1 },
    { kind: 'log', contains: 'ok' },
  ])
  assert.equal(spec.events[0].kind, 'pointer')
  assert.ok(spec.asserts[0].at > 0)
  assert.throws(() => normalizeCase({ events: [], asserts: [{ kind: 'unknown' }] }), /unsupported assert kind/)
  const judged = evaluateAssert({ kind: 'log', contains: 'hit' }, { logs: [{ level: 'info', text: 'hit', time: 0 }] })
  assert.equal(judged.ok, true)
})

test('lua asserts judge on the returned value: false/nil fail, truthy and diagnostics pass', () => {
  const snap = { tree: [], logs: [], signals: [], serverLogs: [], vars: {}, serverVars: {} }
  assert.equal(evaluateAssert({ kind: 'lua', source: 'return true' }, snap).ok, true)
  assert.equal(evaluateAssert({ kind: 'lua', source: 'local a = 1' }, snap).ok, true, 'chunk without return passes')
  const failed = evaluateAssert({ kind: 'lua', source: 'return false' }, snap)
  assert.equal(failed.ok, false, 'return false must not pass silently')
  assert.equal(failed.actual, false)
  assert.equal(evaluateAssert({ kind: 'lua', source: 'return nil' }, snap).ok, false, 'return nil must not pass silently')
  assert.equal(evaluateAssert({ kind: 'lua', source: 'return true, 1' }, snap).ok, true, 'first result decides, not the stack top')
  const reading = evaluateAssert({ kind: 'lua', source: 'return "requiredHeight=62.3"' }, snap)
  assert.equal(reading.ok, true)
  assert.equal(reading.actual, 'requiredHeight=62.3', 'diagnostic return is surfaced as actual')
  assert.equal(evaluateAssert({ kind: 'lua', source: 'error("boom")' }, snap).ok, false)
})

test('lua query.control exposes engine fields so value assertions cannot be vacuously true', () => {
  const snap = {
    tree: [{ id: 1, name: '色块', kind: 'image', imageColor: -197121, imageId: 100001, sizeDeltaX: 10, sizeDeltaY: 10, children: [] }],
    logs: [], signals: [], serverLogs: [], vars: {}, serverVars: {},
  }
  const read = `
local c = query.control("色块")
if c == nil then error("missing control") end
if c.imageColor == nil then error("assert layer is missing imageColor") end
`
  const pass = evaluateAssert({ kind: 'lua', source: `${read} return c.imageColor == -197121` }, snap)
  assert.equal(pass.ok, true, pass.message)
  const fail = evaluateAssert({ kind: 'lua', source: `${read} return c.imageColor == -197122` }, snap)
  assert.equal(fail.ok, false, 'a different colour must turn the assertion red')
})

test('control asserts read nested play-tree fields imported from the engine (textLayout.fits)', () => {
  const studio = createStudio()
  studio.patch({ op: 'add', kind: 'textbox', parentId: 'n1', name: '裁剪探针' })
  const id = studio.get().selectedId
  studio.patch({ op: 'set', id, key: 'text', value: '一行二十号字' })
  studio.patch({ op: 'set', id, key: 'fontSize', value: 22 })
  studio.patch({ op: 'set', id, key: 'height', value: 20 })
  const play = studio.playStart({ inspect: true })
  try {
    const node = play.tree[0].children.find((child) => child.name === '裁剪探针')
    assert.equal(typeof node.textLayout.requiredHeight, 'number', 'play tree carries the engine text layout')
    const clipped = evaluateAssert({ kind: 'control', name: '裁剪探针', field: 'textLayout.fits', equals: false }, play)
    assert.equal(clipped.ok, true)
    assert.equal(clipped.actual, false)
    const wrong = evaluateAssert({ kind: 'control', name: '裁剪探针', field: 'textLayout.fits', equals: true }, play)
    assert.equal(wrong.ok, false, 'engine truth must be able to fail the assertion')
    assert.equal(wrong.actual, false)
  } finally {
    studio.playStop()
  }
})
