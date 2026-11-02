import { createRuntime } from 'qxqy-lua-runtime'

function same(actual, expected) {
  return JSON.stringify(actual) === JSON.stringify(expected)
}

function walkTree(nodes, visit) {
  for (const node of nodes || []) {
    visit(node)
    if (node.children?.length) walkTree(node.children, visit)
  }
}

function findControl(tree, { id, name }) {
  let hit = null
  walkTree(tree, (node) => {
    if (hit) return
    if (id && String(node.id) === String(id)) hit = node
    else if (!id && name && node.name === name) hit = node
  })
  return hit
}

function readField(control, field) {
  if (!control) return undefined
  // 点号路径：让断言能读到嵌套字段，例如 play 树的 'textLayout.fits'
  // （文字拟合、富文本行数这类"引擎内部判定"是嵌套对象，没有路径就永远断言不到）
  if (typeof field === 'string' && field.includes('.')) {
    return field.split('.').reduce((o, k) => (o == null ? undefined : o[k]), control)
  }
  if (Object.prototype.hasOwnProperty.call(control, field)) return control[field]
  if (control.box && Object.prototype.hasOwnProperty.call(control.box, field)) return control.box[field]
  return undefined
}

function makeQuery(snap) {
  return {
    var(entityType, name) {
      return snap.server?.vars?.[entityType]?.[name]?.value ?? null
    },
    logs() {
      return (snap.logs || []).map((row) => row.text)
    },
    logContains(text) {
      return (snap.logs || []).some((row) => String(row.text || '').includes(String(text)))
    },
    serverLogs() {
      return (snap.server?.logs || snap.serverLogs || []).map((row) => row.text)
    },
    serverLogContains(text) {
      return (snap.server?.logs || snap.serverLogs || []).some((row) => String(row.text || '').includes(String(text)))
    },
    control(name) {
      const node = findControl(snap.tree, { name: String(name) })
      if (!node) return null
      // 2026-11-02：补齐引擎真值字段。此前只暴露 9 个标量，**读不到 imageColor 等**——
      // 于是 `x.imageColor ~= EMPTY` 恒为 true（nil ≠ 数字），用例变成"有没有 bug 都绿"的假绿。
      // tests/75 就是这么写出来的，靠变异测试才发现。
      return {
        id: node.id,
        name: node.name,
        kind: node.kind,
        active: node.active,
        visible: node.visible,
        pressed: node.pressed,
        text: node.text,
        interactable: node.interactable,
        // 引擎真值（tree 节点上本来就有的平铺字段）
        imageColor: node.imageColor,
        imageId: node.imageId,
        imageSource: node.imageSource,
        primitive: node.primitive,
        anchoredPositionX: node.anchoredPositionX,
        anchoredPositionY: node.anchoredPositionY,
        sizeDeltaX: node.sizeDeltaX,
        sizeDeltaY: node.sizeDeltaY,
        fontSize: node.fontSize,
        fontColor: node.fontColor,
        textLayout: node.textLayout,
      }
    },
    signals(direction) {
      const key = direction === 'outbound' ? 'outbound' : 'inbound'
      return (snap.server?.[key] || []).map((row) => ({ name: row.name, values: row.values }))
    },
  }
}

function evalJsonAssert(assert, snap) {
  if (assert.kind === 'log') {
    const logs = assert.source === 'server'
      ? (snap.server?.logs || snap.serverLogs || [])
      : (snap.logs || [])
    const hit = logs.some((row) => {
      if (assert.level && row.level !== assert.level) return false
      return String(row.text || '').includes(assert.contains)
    })
    return hit
      ? { ok: true, actual: assert.contains }
      : { ok: false, actual: logs.map((row) => row.text).slice(-8), expected: assert.contains }
  }
  if (assert.kind === 'control') {
    const control = findControl(snap.tree, assert)
    if (!control) {
      return { ok: false, actual: null, expected: assert.equals, message: `control not found: ${assert.id || assert.name}` }
    }
    const actual = readField(control, assert.field)
    return same(actual, assert.equals)
      ? { ok: true, actual }
      : { ok: false, actual, expected: assert.equals }
  }
  if (assert.kind === 'var') {
    const bag = snap.server?.vars?.[assert.entityType]
    const missing = !bag || !Object.prototype.hasOwnProperty.call(bag, assert.name)
    const actual = missing ? null : bag[assert.name].value
    return same(actual, assert.equals)
      ? { ok: true, actual }
      : { ok: false, actual, expected: assert.equals }
  }
  if (assert.kind === 'signal') {
    const list = assert.direction === 'outbound' ? (snap.server?.outbound || []) : (snap.server?.inbound || [])
    const hit = list.find((row) => row.name === assert.name && (assert.values === undefined || same(row.values, assert.values)))
    return hit
      ? { ok: true, actual: hit.values }
      : { ok: false, actual: list.map((row) => ({ name: row.name, values: row.values })), expected: { name: assert.name, values: assert.values ?? null } }
  }
  if (assert.kind === 'tree') {
    const exists = Boolean(findControl(snap.tree, { name: assert.name }))
    return exists === assert.exists
      ? { ok: true, actual: exists }
      : { ok: false, actual: exists, expected: assert.exists }
  }
  return { ok: false, message: `unsupported assert kind ${assert.kind}` }
}

function evalLuaAssert(source, snap) {
  const rt = createRuntime()
  try {
    // 返回值不再丢弃：lua 断言**既可以用 assert() 抛错表达失败，也可以 return false / nil**。
    // 2026-11-01 实证：只认抛错时，`return false` 会静默通过 —— 我据此写出过一条"变异后依然绿"
    // 的假绿用例（tests/75），排查花了两轮。这里把返回值透出来，并让 false/nil 算失败。
    const ret = rt.evalQueryScript(source, makeQuery(snap))
    if (ret === false || ret === null) {
      return { ok: false, actual: ret === null ? 'nil' : false,
        message: 'lua 断言返回了 ' + (ret === null ? 'nil' : 'false') + '（未抛错但判定为失败）' }
    }
    // 字符串返回值当作诊断信息透出（便于失败时直接看到读数，而不是只看到 ok:false）
    return { ok: true, actual: ret === undefined ? true : ret }
  } catch (err) {
    return { ok: false, message: err?.message || String(err) }
  } finally {
    rt.destroy()
  }
}

export function evaluateAssert(assert, snap) {
  if (assert.kind === 'lua') return evalLuaAssert(assert.source, snap)
  return evalJsonAssert(assert, snap)
}
