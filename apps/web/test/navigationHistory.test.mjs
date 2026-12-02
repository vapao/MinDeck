import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setImmediate as settle } from 'node:timers/promises'
import { createNavigation } from '../src/navigationHistory.ts'

function browser(path = '/', mobile = true) {
  const entries = [{ path: 'external', state: null }, { path, state: null }]
  let index = 1
  let nav
  const history = {
    get state() { return entries[index].state },
    pushState(state, _, path) { entries.splice(++index, Infinity, { state, path }) },
    replaceState(state, _, path) { entries[index] = { state, path } },
    back() { this.go(-1) },
    go(offset) {
      const to = index + offset
      assert.ok(to >= 0 && to < entries.length, 'traverse only existing entries')
      queueMicrotask(() => { index = to; if (index) nav.popped() })
    },
  }
  const connect = () => createNavigation({ history, url: () => entries[index].path, mobile: () => mobile, changed() {} })
  nav = connect()
  return {
    get nav() { return nav }, widen() { mobile = false }, refresh() { nav = connect() },
    stack: () => entries.slice(1, index + 1).map(e => e.path),
    at: () => [entries[index].path, history.state?.kind],
    async back() { history.back(); await settle() },
    async forward() { history.go(1); await settle() },
  }
}

test('cold mobile root shows the drawer and Back can immediately leave', async () => {
  const b = browser()
  b.nav.prepare()
  assert.deepEqual(b.at(), ['/', 'drawer'])
  await b.back()
  assert.equal(b.at()[0], 'external')
})

test('desktop root and mobile deep links start on their pages', () => {
  assert.equal(browser('/', false).nav.state().kind, 'page')
  for (const path of ['/s/deep', '/room', '/settings', '/workspaces']) {
    assert.equal(browser(path).nav.state().kind, 'page')
  }
})

for (const target of ['close', '/', '/sessions']) {
  test(`cold drawer → ${target} closes, survives refresh, and Back restores the drawer`, async () => {
    const b = browser()
    const path = target === 'close' ? '/' : target
    if (target === 'close') b.nav.closeDrawer()
    else b.nav.navigate(target, { replace: true })
    b.refresh()
    assert.deepEqual(b.at(), [path, 'page'])
    await b.back()
    assert.deepEqual(b.at(), [path, 'drawer'])
  })
}

for (const mobile of [true, false]) {
  test(`${mobile ? 'mobile' : 'desktop'} detail arrows traverse real parents without bouncing back`, async () => {
    const b = browser('/', mobile)
    b.nav.prepare()
    b.nav.navigate('/inbox/report/1')
    b.nav.navigate('/s/2')
    b.nav.goBack('/')
    await settle()
    assert.equal(b.at()[0], '/inbox/report/1')
    await b.back()
    assert.equal(b.at()[0], '/')
    await b.back()
    assert.deepEqual(b.at(), mobile ? ['/', 'drawer'] : ['external', undefined])
  })
}

test('a deep link without an app parent replaces itself and keeps external history', async () => {
  const b = browser('/settings#desktop-helper', false)
  b.nav.goBack('/')
  assert.deepEqual(b.stack(), ['/'])
  await b.back()
  assert.equal(b.at()[0], 'external')
})

test('drawer switches roots, retains the background, and leaves exit to the browser', async () => {
  const b = browser('/room/project')
  b.nav.prepare()
  const initial = b.stack()
  b.nav.prepare()
  assert.deepEqual(b.stack(), initial)
  b.nav.openDrawer()
  await settle()
  assert.deepEqual(b.at(), ['/room/project', 'drawer'])
  b.nav.navigate('/schedules', { replace: true })
  await b.back()
  assert.deepEqual(b.at(), ['/schedules', 'drawer'])
  await b.back()
  assert.deepEqual(b.at(), ['/schedules', 'exit-guard'])
  b.nav.closeDrawer()
  assert.deepEqual(b.at(), ['/schedules', 'page'])
  await b.back()
  await b.back()
  b.nav.navigate('/todos')
  assert.deepEqual(b.at(), ['/todos', 'page'])
  await b.back()
  await b.back()
  await b.back()
  assert.equal(b.at()[0], 'external')
})

for (const target of ['/workspaces', '/settings']) {
  test(`drawer → ${target} preserves the original Room across refresh`, async () => {
    const b = browser('/room/project')
    b.nav.prepare()
    await b.back()
    b.nav.navigate(target)
    b.refresh()
    b.nav.goBack('/')
    await settle()
    assert.deepEqual(b.at(), ['/room/project', 'page'])
    await b.back()
    assert.deepEqual(b.at(), ['/room/project', 'drawer'])
  })
}

test('nested overlays pop in reverse order and keep the underlying page', async () => {
  const b = browser('/room')
  const closed = []
  for (const name of ['Changes', 'preview', 'confirm']) {
    b.nav.register(name, { dismiss: () => closed.push(name), intercept: () => false })
    await settle()
  }
  for (const name of ['confirm', 'preview', 'Changes']) {
    await b.back()
    assert.equal(closed.at(-1), name)
  }
  assert.deepEqual(b.at(), ['/room', 'page'])
  await b.back()
  assert.deepEqual(b.at(), ['/room', 'drawer'])
})

test('closing a form and navigating in the same turn leaves no form in the back path', async () => {
  const b = browser('/sessions')
  const unregister = b.nav.register('form', { dismiss() {}, intercept: () => false })
  await settle()
  unregister()
  b.nav.navigate('/workspaces')
  await settle()
  assert.deepEqual(b.at(), ['/workspaces', 'page'])
  await b.back()
  assert.deepEqual(b.at(), ['/sessions', 'page'])
})

test('unsaved preview stays behind its discard confirmation when Back is intercepted', async () => {
  const b = browser('/room')
  let dirty = true
  b.nav.register('editor', { intercept() {
    if (!dirty) return false
    b.nav.register('confirm', { intercept: () => false, dismiss() {} })
    return true
  }, dismiss() {} })
  await settle()
  await b.back()
  assert.deepEqual(b.nav.state().layers, ['editor', 'confirm'])
  await b.back()
  assert.deepEqual(b.nav.state().layers, ['editor'])
  dirty = false
  await b.back()
  assert.deepEqual(b.at(), ['/room', 'page'])
})

test('refresh and Forward discard unmounted overlays without adding entries', async () => {
  const b = browser('/todos')
  b.nav.register('edit', { intercept: () => false, dismiss() {} })
  await settle()
  b.refresh()
  await settle()
  assert.deepEqual(b.at(), ['/todos', 'page'])
  await b.forward()
  assert.deepEqual(b.at(), ['/todos', 'page'])
  await b.back()
  assert.deepEqual(b.at(), ['/todos', 'drawer'])
})

test('activated mobile deep links honor the arrow fallback and keep a drawer below it', async () => {
  const b = browser('/s/deep')
  b.nav.prepare()
  const length = b.stack().length
  b.nav.goBack('/sessions')
  assert.equal(b.stack().length, length)
  assert.deepEqual(b.at(), ['/sessions', 'page'])
  await b.back()
  assert.deepEqual(b.at(), ['/sessions', 'drawer'])

  const system = browser('/inbox/report/deep')
  system.nav.prepare()
  await system.back()
  assert.deepEqual(system.at(), ['/', 'page'])
  await system.back()
  assert.deepEqual(system.at(), ['/', 'drawer'])
})

test('desktop Back skips mobile-only entries left by a narrower viewport', async () => {
  const b = browser('/room')
  b.nav.prepare()
  b.widen()
  await b.back()
  assert.deepEqual(b.at(), ['external', undefined])
})

test('an in-page Back during dialog cleanup still returns to the parent page', async () => {
  const b = browser('/')
  b.nav.navigate('/inbox/report/1')
  const unregister = b.nav.register('confirm', { intercept: () => false, dismiss() {} })
  await settle()
  unregister()
  await Promise.resolve()
  b.nav.goBack('/')
  await settle()
  assert.deepEqual(b.at(), ['/', 'page'])
  await b.back()
  assert.deepEqual(b.at(), ['/', 'drawer'])
})
