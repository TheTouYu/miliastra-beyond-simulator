// Static-run texture caching: after a settle window, sibling runs bake into
// RenderTextures and render through proxy sprites. This guards the paths the
// small mask scenes cannot reach: runs actually forming, a settled node
// leaving its run again (once crashed: __runLayer.__run), text deferral, and
// pixel parity with the CPU reference renderer.
import test from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createCanvas, loadImage } from '@napi-rs/canvas'
import { startTestBrowser } from './browser-helper.mjs'
import { renderScenePng } from '../../studio/host-png.js'

const root = fileURLToPath(new URL('../..', import.meta.url))

const W = 320, H = 200
const baseScene = () => ({
  format: 'tree-v1', reset: true, nodes: [
    { id: 1, parent: null, z: 100, group: true, kind: 'container', matrix: { a: 1, b: 0, c: 0, d: 1, tx: W / 2, ty: H / 2 }, sourceWidth: W, sourceHeight: H, name: 'root' },
    { id: 2, parent: 1, z: 90, kind: 'image', primitive: 'rect', imageColor: 0xff336699, imageSource: 'StaticReference', imageId: 100001, sourceWidth: W, sourceHeight: H, matrix: { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 } },
    { id: 3, parent: 1, z: 80, kind: 'image', primitive: 'circle', imageColor: 0xff44cc88, imageSource: 'StaticReference', imageId: 100002, sourceWidth: 80, sourceHeight: 80, matrix: { a: 1, b: 0, c: 0, d: 1, tx: -60, ty: -20 } },
    { id: 4, parent: 1, z: 70, kind: 'image', primitive: 'circle', imageColor: 0xffddaa22, imageSource: 'StaticReference', imageId: 100002, sourceWidth: 50, sourceHeight: 50, matrix: { a: 1, b: 0, c: 0, d: 1, tx: 70, ty: 30 } },
    { id: 5, parent: 1, z: 60, kind: 'textbox', text: '静态文字ABC', fontSize: 20, fontColor: 0xffffffff, bgColor: 0x88000000, sourceWidth: 160, sourceHeight: 36, matrix: { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 60 } },
    { id: 6, parent: 1, z: 50, kind: 'image', primitive: 'rect', imageColor: 0xff2266ee, imageSource: 'StaticReference', imageId: 100001, sourceWidth: 30, sourceHeight: 30, matrix: { a: 1, b: 0, c: 0, d: 1, tx: 40, ty: -50 } },
    { id: 7, parent: 1, z: 40, kind: 'image', primitive: 'rect', imageColor: 0xe6ffffff, imageSource: 'StaticReference', imageId: 100001, sourceWidth: 14, sourceHeight: 90, matrix: { a: 1, b: 0, c: 0, d: 1, tx: 46, ty: -32 } },
  ],
})
const movedMover = { format: 'tree-v1', reset: false, changed: [{ ...baseScene().nodes[5], matrix: { a: 1, b: 0, c: 0, d: 1, tx: -30, ty: 20 } }] }
const SAMPLES = [['bg', 10, 10], ['circleA', 100, 80], ['circleB', 230, 130], ['text', 160, 160], ['moverNew', 130, 120], ['aboveBar', 206, 68]]

test('static sibling runs bake, survive a member leaving, and match the CPU reference', {
  skip: !process.env.QXQY_BROWSER, timeout: 120_000,
}, async t => {
  const bundle = await build({
    stdin: {
      contents: `
        import { PixiPlayRenderer, loadBrowserFont } from '${join(root, 'studio/play/pixi-renderer.js')}'
        import { Rectangle } from 'pixi.js'
        window.PixiPlayRenderer = PixiPlayRenderer
        window.loadBrowserFont = loadBrowserFont
        window.Rectangle = Rectangle
      `,
      sourcefile: 'static-cache-test.js', resolveDir: root,
    },
    bundle: true, platform: 'browser', format: 'esm', write: false, logLevel: 'silent',
    nodePaths: [join(root, 'studio/node_modules')],
  })
  const app = createServer((req, res) => {
    res.setHeader('content-type', req.url === '/bundle.js' ? 'text/javascript' : 'text/html')
    res.end(req.url === '/bundle.js' ? bundle.outputFiles[0].text : '<!doctype html><canvas></canvas><script type="module" src="/bundle.js"></script>')
  })
  await new Promise(resolve => app.listen(0, '127.0.0.1', resolve))
  const directory = mkdtempSync(join(tmpdir(), 'qxqy-static-'))
  let browser
  t.after(async () => { await browser?.close(); await new Promise(resolve => app.close(resolve)); rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }) })
  browser = await startTestBrowser(directory)
  await browser.navigate(`http://127.0.0.1:${app.address().port}`)
  await browser.wait('window.PixiPlayRenderer')

  const scene = baseScene()
  const out = await browser.evaluate(`(async () => {
    const renderer = new window.PixiPlayRenderer(document.querySelector('canvas'))
    await renderer.ready
    await renderer.applyScene(${JSON.stringify(scene)}, ${W}, ${H})
    // settle: statics must enter cached runs within this window
    for (let i = 0; i < 12; i++) await renderer.applyScene({ format: 'tree-v1', reset: false, changed: [] }, ${W}, ${H})
    const counts = []
    for (const host of [renderer.app.stage, ...renderer.nodes.values()]) {
      for (const run of host.__staticRuns || []) counts.push(run.layer.children.length)
    }
    // a settled member leaves its run (attachNode re-path) and the run rebakes
    await renderer.applyScene(${JSON.stringify(movedMover)}, ${W}, ${H})
    await renderer.applyScene({ format: 'tree-v1', reset: false, changed: [] }, ${W}, ${H})
    const pixels = renderer.app.renderer.extract.pixels({ target: renderer.app.stage, frame: new window.Rectangle(0, 0, ${W}, ${H}) })
    return { runCounts: counts, data: pixels.pixels, width: pixels.width }
  })()`)
  assert.ok(out.runCounts.some(count => count >= 3), `expected a baked run with >=3 members, got ${JSON.stringify(out.runCounts)}`)

  const finalScene = { ...scene, nodes: scene.nodes.map(n => n.id === 6 ? { ...n, matrix: movedMover.changed[0].matrix } : n) }
  const png = renderScenePng(finalScene, W, H, { background: 'transparent' })
  const ctx = createCanvas(W, H).getContext('2d')
  ctx.drawImage(await loadImage(png.data), 0, 0)
  for (const [label, x, y] of SAMPLES) {
    const gpu = [out.data[(y * out.width + x) * 4], out.data[(y * out.width + x) * 4 + 1], out.data[(y * out.width + x) * 4 + 2], out.data[(y * out.width + x) * 4 + 3]]
    const p = ctx.getImageData(x, y, 1, 1).data
    const expected = [p[0] * p[3] / 255, p[1] * p[3] / 255, p[2] * p[3] / 255, p[3]]
    // Tolerance 6: the cached GPU path reproduces the nominal control color
    // exactly; the @napi-rs reference circles can differ a few units per
    // channel. A stale or missing cached layer would be off by far more.
    gpu.forEach((channel, c) => assert.ok(Math.abs(channel - expected[c]) <= 6,
      `${label} @${x},${y} GPU=${gpu.map(v => v.toFixed(0))} ref=${expected.map(v => v.toFixed(0))}`))
  }
})
