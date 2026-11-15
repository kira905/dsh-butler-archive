// 失败软着陆夹具（0.5.2）：宿主 API 缺了以后，插件必须「不抛 + 一行 warn + 零副作用」。
//
// 为什么要有这个夹具：
//   删掉 peerDependencies 之后 pnpm 不再拦宿主版本；一旦某个 API 被改名/移除，
//   插件会在加载期直接抛，**连带整个 profile 起不来** —— 比"版本不匹配"严重得多。
//   本夹具造一个「宿主缺该 API」的假 ctx / 假 client，断言三件事：
//     ① 不抛异常  ② 打出了那条 warn（含包名与 API 名）  ③ 后续副作用一次都没执行
//
// 跑法：node scripts/test-fail-soft.mjs
import { fileURLToPath } from 'node:url'

let pass = 0
let fail = 0
function ok(cond, label, detail = '') {
  if (cond) {
    pass += 1
    console.log(`[OK]   ${label}${detail ? ` :: ${detail}` : ''}`)
  } else {
    fail += 1
    console.log(`[FAIL] ${label}${detail ? ` :: ${detail}` : ''}`)
  }
}
function section(title) {
  console.log(`\n=== ${title} ===`)
}

const PKG = '@kira905/dsh-butler-archive'
const EXPECT_WARN = (api) => `[${PKG}] 宿主缺 ${api}（版本可能不匹配），本插件已跳过，不影响其它插件`

/** 捕获 console.warn（返回收集数组 + 还原函数）。 */
function captureWarn() {
  const lines = []
  const orig = console.warn
  console.warn = (...args) => lines.push(args.map((a) => String(a)).join(' '))
  return { lines, restore: () => { console.warn = orig } }
}

/** 捕获全局定时器注册（断言"没起定时器"）。 */
function captureTimers() {
  const origSetInterval = globalThis.setInterval
  const origSetTimeout = globalThis.setTimeout
  let count = 0
  const fake = () => { count += 1; return { unref() {} } }
  globalThis.setInterval = fake
  globalThis.setTimeout = fake
  return {
    get count() { return count },
    restore: () => { globalThis.setInterval = origSetInterval; globalThis.setTimeout = origSetTimeout },
  }
}

/** 客户端 factory 只加载一次（CJS 模块缓存 ⇒ 二次 import 不会重跑 load）。 */
async function loadClientFactory() {
  const captured = []
  globalThis.window = { __ModuleLoader__: { load: (def) => captured.push(def) } }
  await import(new URL('../lib/client.js', import.meta.url).href)
  return { captured, def: captured[0] ?? null }
}

const stubReact = {
  createElement: () => ({ type: 'stub' }),
  useState: () => [null, () => {}],
  useEffect: () => {},
  useCallback: (fn) => fn,
  useRef: () => ({ current: null }),
}
function makeRequire() {
  return (id) => {
    if (id === 'react') return stubReact
    throw new Error('夹具：意料之外的 require(' + id + ')')
  }
}

// ───────────────────────────────────────────────────────────────────────────
section('① 服务端 /lib/index.js：宿主没有 webServer.register（也没有 server.register）')
// 造法：宿主给了服务对象，但**方法名没了**（服务名还在 ⇒ cordis 的 inject 会放行，
// 于是插件真的会跑 apply —— 这正是最危险的形态）。
{
  const plugin = await import(new URL('../lib/index.js', import.meta.url).href)
  const warn = captureWarn()
  const timers = captureTimers()
  // 探针：守卫必须真的去问过 `register`（正面证据），而不是"根本没看"。
  let registerLookups = 0
  const webServer = new Proxy({}, {
    get(target, key) {
      if (key === 'register') { registerLookups += 1; return undefined }
      return target[key]
    },
  })
  const ctx = {
    // 服务在、方法不在
    webServer,
    server: { unregister() {} },
    logger: { info() {}, warn() {} },
  }
  let threw = null
  let dispose = null
  try {
    dispose = plugin.apply(ctx)
  } catch (error) {
    threw = error
  }
  timers.restore()
  warn.restore()

  ok(threw === null, '缺 webServer.register：apply 不抛异常', threw === null ? 'threw=null' : `threw=${String(threw?.message ?? threw)}`)
  ok(
    warn.lines.some((line) => line === EXPECT_WARN('webServer.register')),
    '打出预期 warn（含包名 + API 名，逐字一致）',
    warn.lines.length > 0 ? warn.lines.join(' | ') : '(没有 warn)',
  )
  ok(registerLookups >= 1, '守卫确实探过 register（不是"根本没看"）', `lookups=${registerLookups}`)
  ok(timers.count === 0, '零定时器（自动归档定时器也没起）', `timers=${timers.count}`)
  ok(dispose === undefined, '返回 undefined（宿主不需要清理）', `typeof dispose=${typeof dispose}`)

  // 幂等：再 apply 一次也不许抛、不许重复刷 warn
  const warn2 = captureWarn()
  let threw2 = null
  try {
    plugin.apply(ctx)
  } catch (error) {
    threw2 = error
  }
  warn2.restore()
  ok(threw2 === null, '第二次 apply 同样不抛', threw2 === null ? 'threw=null' : String(threw2?.message ?? threw2))
  ok(warn2.lines.length === 0, '同一 API 只 warn 一次（不刷屏）', `warnLines=${warn2.lines.length}`)
}

// ───────────────────────────────────────────────────────────────────────────
const client = await loadClientFactory()
ok(client.captured.length === 1, '客户端模块已登记（window.__ModuleLoader__.load 被调 1 次）', `defs=${client.captured.length}`)
ok(client.def?.id === PKG, '登记 id == 包名', String(client.def?.id))
const clientMod = client.def.factory(makeRequire())

section('② 客户端 /lib/client.js：宿主缺 ctx.effect')
{
  const warn = captureWarn()
  let effectCalls = 0
  let localeCalls = 0
  let sectionCalls = 0
  // 有 slots 与 locale，但**没有 effect**
  const ctx = {
    locale: { register() { localeCalls += 1 }, bind() { return (k) => k } },
    slots: { inject() { sectionCalls += 1 }, register() { sectionCalls += 1 } },
  }
  let threw = null
  try {
    clientMod.apply(ctx)
  } catch (error) {
    threw = error
  }
  warn.restore()

  ok(threw === null, '缺 ctx.effect：apply 不抛', threw === null ? 'threw=null' : `threw=${String(threw?.message ?? threw)}`)
  ok(warn.lines.some((line) => line === EXPECT_WARN('effect')), '打出预期 warn（包名 + effect）', warn.lines.join(' | ') || '(没有 warn)')
  ok(effectCalls === 0, '零 effect 注册', `effectCalls=${effectCalls}`)
  ok(localeCalls === 0, '零字典注册（副作用）', `localeCalls=${localeCalls}`)
  ok(sectionCalls === 0, '零设置分栏注册（副作用）', `sectionCalls=${sectionCalls}`)
}

section('③ 客户端：effect 在、但两套 settings-section API 都没有')
{
  const warn = captureWarn()
  let effectCalls = 0
  let localeCalls = 0
  const ctx = {
    effect(fn) { effectCalls += 1; return fn() },
    locale: { register() { localeCalls += 1 }, bind() { return (k) => k } },
    // slots 没有 inject/register；settings 也没有 installSection
    slots: {},
    settings: {},
  }
  let threw = null
  try {
    clientMod.apply(ctx)
  } catch (error) {
    threw = error
  }
  warn.restore()

  ok(threw === null, '缺 settings-section 两套 API：apply 不抛', threw === null ? 'threw=null' : `threw=${String(threw?.message ?? threw)}`)
  ok(
    warn.lines.some((line) => line.startsWith(`[${PKG}] 宿主缺 settings.section 注册面`)),
    '打出预期 warn（包名 + settings.section 注册面）',
    warn.lines.join(' | ') || '(没有 warn)',
  )
  ok(effectCalls === 0, '零 effect 注册', `effectCalls=${effectCalls}`)
  ok(localeCalls === 0, '零字典注册（副作用）', `localeCalls=${localeCalls}`)
}

section('④ 不误伤：宿主 API 都在时行为不变（effect / 字典 / 分栏各注册一次）')
{
  const warn = captureWarn()
  let effectCalls = 0
  let localeCalls = 0
  let injects = 0
  const ctx = {
    effect(fn) { effectCalls += 1; return fn() },
    locale: { register() { localeCalls += 1 }, bind() { return (k) => k } },
    slots: { inject() { injects += 1 }, register: () => () => {} },
  }
  let threw = null
  try {
    clientMod.apply(ctx)
  } catch (error) {
    threw = error
  }
  warn.restore()

  ok(threw === null, '正常路径不抛', threw === null ? 'threw=null' : String(threw?.message ?? threw))
  ok(warn.lines.length === 0, '正常路径不 warn', warn.lines.join(' | ') || '(没有 warn)')
  ok(effectCalls === 1, 'effect 注册一次', `effectCalls=${effectCalls}`)
  ok(localeCalls === 1, '字典注册一次', `localeCalls=${localeCalls}`)
  ok(injects === 1, 'settings.section 注入一次', `injects=${injects}`)
}

// ───────────────────────────────────────────────────────────────────────────
console.log(`\n=== 结果：通过 ${pass} / 失败 ${fail} ===`)
if (fail > 0) {
  console.log('FAIL-SOFT FIXTURE FAILED')
  process.exitCode = 1
} else {
  console.log('FAIL-SOFT FIXTURE PASSED')
}
