/**
 * Static guards for the market page, written after four real bugs shipped from this file.
 *
 * All four were invisible to every other test in the repo, because they only exist in the interaction
 * between the markup, the CSS and the script:
 *
 *  1. The categories vocabulary is an object map (`{ui: {en, zh}}`), and parsing it as a string array
 *     produced **zero** chips — the market looked like it had no categories at all.
 *  2. A second `<style>` block inside `<body>` re-declared `.chips` with `flex-wrap: wrap`, overriding
 *     the head's single-row rule: twenty-three categories wrapped into four rows and ate the list.
 *  3. `[hidden]` (a UA rule) lost to author `display: flex`, so the installed view kept the market's
 *     sort/filter/pager rows on screen while claiming to hide them.
 *  4. The page had no way to say what it rendered, so "loads fine, paints nothing" was undetectable.
 *
 * These checks are cheap and deterministic; the visual ones live in `scripts/preview-market.mjs`,
 * which renders this same page with a stub bridge and real catalog data.
 */

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'

const page = readFileSync(fileURLToPath(new URL('./market-ui/index.html', import.meta.url)), 'utf8')
const script = /<script>([\s\S]*)<\/script>/u.exec(page)?.[1] ?? ''
const markup = page.replace(/<script>[\s\S]*?<\/script>/gu, '')

test('the page carries exactly one style block, and it is in the head', () => {
  const styles = page.match(/<style\b/gu) ?? []
  assert.equal(styles.length, 1, 'a second style block can silently override the layout (see .chips)')
  const headEnd = page.indexOf('</head>')
  assert.ok(page.indexOf('<style') < headEnd, 'styles belong in the head')
})

test('`hidden` beats author display rules', () => {
  // Without this, `node.hidden = true` does nothing to a `display: flex` toolbar: the installed view
  // kept the market's controls, which is exactly what the user reported.
  assert.match(page, /\[hidden\]\s*\{\s*display:\s*none\s*!important;?\s*\}/u)
})

/** Extract the body of one `@media` block, braces included, so nested rules stay inside it. */
function mediaBlock(source: string, header: string): string {
  const start = source.indexOf(header)
  if (start < 0) return ''
  let depth = 0
  for (let index = source.indexOf('{', start); index !== -1; index++) {
    if (source[index] === '{') depth++
    else if (source[index] === '}') {
      depth--
      if (depth === 0) return source.slice(start, index + 1)
    }
  }
  return ''
}

test('reduced motion slows the progress spinner instead of freezing it or spinning it at 1000 rps', () => {
  // `animation-duration: 1ms` alone turns an infinite spin into ~1000 rotations per second, which is what
  // a Windows user with 「动画效果」off saw in the install/update progressbar. Pinning the iteration count
  // to 1 fixed that but froze the ring, and a still ring reads as "stuck" rather than "working" — the user
  // reported exactly that. So the blanket rule stays (one-shot animations jump to their end state) and the
  // progress ring keeps a slower infinite spin.
  const block = mediaBlock(page, '@media (prefers-reduced-motion: reduce)')
  assert.ok(block !== '', 'the reduced-motion block must exist')
  assert.match(block, /\*\s*\{[^}]*animation-duration:\s*1ms/u, 'one-shot animations must collapse to their end state')
  const spinner = /\.spinner\s*\{([^}]*)\}/u.exec(block)?.[1] ?? ''
  assert.match(spinner, /animation:\s*spin\s+1\.5s\s+linear\s+infinite/u,
    'the spinner must keep a slow infinite spin: 1ms means 1000 rps, iteration-count 1 means a frozen ring')
})

test('the category bar is a single scrolling row, never a wrapping block', () => {
  const rule = /\.catbar\s*\{([^}]*)\}/u.exec(page)?.[1] ?? ''
  assert.match(rule, /overflow-x:\s*auto/u, '.catbar must scroll horizontally')
  assert.doesNotMatch(rule, /flex-wrap:\s*wrap/u, '.catbar must not wrap: it would eat the list area')
})

test('every element the script looks up actually exists in the markup', () => {
  const ids = new Set([...markup.matchAll(/id="([A-Za-z0-9_-]+)"/gu)].map(match => match[1]))
  const looked = new Set([...script.matchAll(/\bel\('([A-Za-z0-9_-]+)'\)/gu)].map(match => match[1]))
  assert.ok(looked.size > 20, 'sanity: the script should look up a lot of elements')
  const missing = [...looked].filter(id => !ids.has(id))
  assert.deepEqual(missing, [], `the script looks up ids that do not exist: ${missing.join(', ')}`)
})

test('there is no built-in catalog and GitHub install stays behind a dialog', () => {
  assert.doesNotMatch(markup, /id="githubRow"/u, 'the GitHub input must not be a permanent toolbar')
  assert.doesNotMatch(markup, /社区目录/u, 'the market must not ship a built-in community source')
  assert.match(markup, /id="github-open"/u)
  assert.match(markup, /id="github-dialog"[\s\S]*id="github-input"[\s\S]*id="github-go"/u)
  assert.match(script, /function showNoSources/u)
  assert.match(script, /还没有市场源/u)
})

test('the market chrome is switched as blocks, so a view never keeps another view controls', () => {
  assert.match(script, /querySelectorAll\('\.market-only'\)/u, 'switchView must toggle .market-only blocks')
  const blocks = page.match(/class="[^"]*market-only/gu) ?? []
  assert.ok(blocks.length >= 4, `expected the toolbar, chips, status and skipped blocks marked: found ${String(blocks.length)}`)
})

test('the source rail collapses and lists every source instead of hiding them in a select', () => {
  assert.match(markup, /id="rail-toggle"[^>]*aria-expanded="true"[^>]*aria-controls="rail-body"/u)
  assert.match(markup, /id="rail-body"/u)
  assert.match(markup, /id="rail-toggle"[^>]*aria-label="收起市场源"/u)
  assert.match(markup, /id="source-list"[^>]*role="listbox"/u)
  assert.doesNotMatch(markup, /id="source-select"/u, 'the rail must not hide every source but one in a select')
  assert.doesNotMatch(markup, /id="source-status"/u)
  assert.match(page, /body\[data-rail="collapsed"\] \.app\s*\{\s*grid-template-columns:\s*54px/u, 'collapsing must give the workspace the freed width')
  assert.match(page, /body\[data-rail="collapsed"\] \.rail-body\s*\{\s*display:\s*none/u)
  assert.match(page, /body\[data-rail="collapsed"\] \.rail-collapsed-label/u)
})

test('every source is its own button, and clicking one switches the catalog', () => {
  const selectStart = script.indexOf('function selectSource')
  const renderStart = script.indexOf('function renderSources', selectStart)
  assert.ok(selectStart !== -1 && renderStart > selectStart)
  const select = script.slice(selectStart, renderStart)
  assert.match(select, /sources\.selected = id/u)
  assert.match(select, /void loadCatalog\(0\)/u)

  const renderEnd = script.indexOf('async function loadSources', renderStart)
  assert.ok(renderEnd > renderStart)
  const render = script.slice(renderStart, renderEnd)
  assert.match(render, /el\('source-count'\)\.textContent/u)
  assert.match(render, /button\.dataset\.sourceId = source\.id/u)
  assert.match(render, /button\.setAttribute\('role', 'option'\)/u)
  assert.match(render, /button\.setAttribute\('aria-selected'/u)
  assert.match(render, /button\.addEventListener\('click', \(\) => selectSource\(source\.id\)\)/u)
  assert.doesNotMatch(render, /source-item-url/u, 'the rail shows only the market name')
  assert.match(render, /title\.textContent = source\.title \|\| source\.id/u)
  assert.match(render, /source-empty/u)
})

test('Git entries use the same install label as registry entries', () => {
  assert.doesNotMatch(script, /Git 固定提交/u)
  assert.match(script, /installButton\.textContent = here \? '重新安装' : '安装'/u)
})

test('the rail collapse state is remembered', () => {
  assert.match(script, /const RAIL_STORAGE_KEY = 'dsh-market-rail-collapsed'/u)
  assert.match(script, /function readRailCollapsed\(\)/u)
  assert.match(script, /function applyRailCollapsed\(collapsed, persist\)/u)
  assert.match(script, /localStorage\.setItem\(RAIL_STORAGE_KEY/u)
  assert.match(script, /applyRailCollapsed\(readRailCollapsed\(\), false\)/u)
})

test('installed updates are checked per card, not by marking every card while one request runs', () => {
  assert.match(script, /async function checkOne\(/u)
  assert.match(script, /api\.checkUpdate\(/u)
  assert.match(script, /checked: false/u)
  assert.match(script, /id="check"[^>]*>检查全部/u)
  assert.doesNotMatch(script, /updateStatuses = await api\.updates\(\)/u)
})

test('opening installed runs the unchecked checks in the background', () => {
  assert.match(script, /void checkAllUpdates\(true\)/u)
  assert.match(script, /async function checkAllUpdates\(onlyUnchecked = false\)/u)
  assert.match(script, /!item\.checked && !item\.checking/u)
})

test('a paused plugin stays on the list, dimmed, with 启用 instead of disappearing', () => {
  assert.match(script, /api\.setEnabled\(/u, 'the toggle must go through the shell IPC, not edit the profile from the page')
  assert.match(script, /card\.classList\.add\('is-off'\)/u, 'a paused card must be marked, or it looks enabled')
  assert.match(page, /\.card\.is-off\s*\{[^}]*opacity/u, 'paused must dim the card, not hide it: 启用 has to stay reachable')
  assert.match(script, /toggle\.textContent = entry\.enabled \? '停用' : '启用'/u)
  assert.match(script, /if \(!entry\.enabled\) badges\.push\(\{ text: entry\.disabled \? '已停用' : '未启用'/u)
  const start = script.indexOf('async function toggleEnabled')
  const end = script.indexOf('async function checkOne', start)
  assert.ok(start !== -1 && end > start, 'toggleEnabled must exist on its own, before checkOne')
  const toggle = script.slice(start, end)
  assert.doesNotMatch(toggle, /act\('(uninstall|install|update)'/u, 'pausing is not an install action: dependencies and node_modules stay')
  assert.match(toggle, /await refreshInstalledView\(\)/u, 'the card must re-render from the profile after the toggle')
  assert.match(script, /个已安装' \+ \(off > 0 \? ' · ' \+ String\(off\) \+ ' 个已停用'/u, 'the summary must say how many are paused')
})

test('converted plugins are compared through their recorded source, not written off as non-registry', () => {
  assert.match(script, /entry\.source === 'registry' \|\| entry\.source === 'agent-plugin'/u)
  assert.match(script, /entry\.source === 'other'/u)
  assert.match(script, /转换插件已是最新/u)
  assert.match(script, /source: entry\.source \|\| 'other'/u)
})

test('GitHub install ends progress before refreshing and never reloads the catalog', () => {
  const start = script.indexOf('async function githubAction')
  assert.ok(start !== -1)
  const end = script.indexOf('async function act', start)
  const action = script.slice(start, end)
  assert.match(action, /const result = await api\.installGithub\(target\)[\s\S]*?endProgress\(\)/u)
  assert.doesNotMatch(action, /loadCatalog\(/u)
})

test('the page reports what it rendered', () => {
  assert.match(script, /api\.note\(/u, 'the page must report its render, so a blank market is detectable')
  assert.match(script, /rendered \$\{catalog\.entries\.length\} cards of \$\{catalog\.total\}/u)
  assert.match(script, /typeof api\.note === 'function'/u, 'the report must be guarded for older preloads')
})

test('the page still refuses to fetch or frame anything itself', () => {
  assert.match(page, /Content-Security-Policy[^>]*default-src 'none'/u)
  assert.doesNotMatch(script, /\bfetch\(|XMLHttpRequest|innerHTML/u, 'every registry call goes through the shell')
})
