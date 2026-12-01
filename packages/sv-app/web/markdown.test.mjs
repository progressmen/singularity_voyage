/* Markdown 渲染器纯函数测试（node --test，零依赖）。 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import './markdown.js'
const { render } = globalThis.SvMarkdown

test('标题、粗体、行内代码与链接', () => {
  const html = render('# 标题\n\n这是 **粗体**、*斜体*、`code`，见 [示例](https://example.com)。')
  assert.match(html, /<h1>标题<\/h1>/)
  assert.match(html, /<strong>粗体<\/strong>/)
  assert.match(html, /<em>斜体<\/em>/)
  assert.match(html, /<code>code<\/code>/)
  assert.match(html, /<a href="https:\/\/example.com" target="_blank" rel="noopener noreferrer">示例<\/a>/)
})

test('无序、有序与嵌套列表', () => {
  const html = render('- A\n- B\n  - B1\n  - B2\n\n1. C\n2. D')
  assert.match(html, /<ul><li>A<\/li><li>B<ul><li>B1<\/li><li>B2<\/li><\/ul><\/li><\/ul>/)
  assert.match(html, /<ol><li>C<\/li><li>D<\/li><\/ol>/)
})

test('同缩进切换列表类型不会吞掉后续项', () => {
  const html = render('- A\n1. B\n2. C')
  assert.match(html, /<ul><li>A<\/li><\/ul>/)
  assert.match(html, /<ol><li>B<\/li><li>C<\/li><\/ol>/)
})

test('表格与对齐', () => {
  const html = render('| 名称 | 数值 |\n| --- | ---: |\n| A | 1 |')
  assert.match(html, /<table>/)
  assert.match(html, /<th>名称<\/th>/)
  assert.match(html, /<th style="text-align:right">数值<\/th>/)
  assert.match(html, /<td style="text-align:right">1<\/td>/)
})

test('代码块内容不参与行内格式化', () => {
  const html = render('```js\nconst x = "**not bold**"\n```')
  assert.match(html, /<pre><code class="language-js">const x = &quot;\*\*not bold\*\*&quot;<\/code><\/pre>/)
  assert.ok(!html.includes('<strong>'))
})

test('引用与分隔线', () => {
  const html = render('> 第一行\n> 第二行\n\n---')
  assert.match(html, /<blockquote>第一行<br>第二行<\/blockquote>/)
  assert.match(html, /<hr>/)
})

test('转义原始 HTML，拒绝 javascript 链接', () => {
  const html = render('<script>alert(1)</script>\n\n[bad](javascript:alert(1))')
  assert.ok(!html.includes('<script>'))
  assert.ok(html.includes('&lt;script&gt;'))
  assert.ok(!html.includes('href="javascript:'))
  assert.match(html, /\[bad\]\(javascript:alert\(1\)\)/)
})

test('snake_case 不会被斜体化', () => {
  const html = render('变量 snake_case_name 保持不变')
  assert.ok(!html.includes('<em>'))
  assert.ok(html.includes('snake_case_name'))
})

test('图片：http(s) 与工作区相对路径都能渲染，且先于链接处理', () => {
  const html = render('![示意图](https://example.com/a.png)')
  assert.match(html, /<img src="https:\/\/example.com\/a.png" alt="示意图" class="md-image" loading="lazy" referrerpolicy="no-referrer">/)
  assert.ok(!html.includes('<a '))
  const unsafe = render('![x](javascript:alert(1))')
  assert.ok(!unsafe.includes('<img'))
})

test('图片：工作区相对路径改写为本地配图接口', () => {
  const html = render('![天安门](天安门图片/01.jpg)')
  assert.match(
    html,
    /<img src="\/sv\/api\/image\?path=%E5%A4%A9%E5%AE%89%E9%97%A8%E5%9B%BE%E7%89%87%2F01\.jpg" alt="天安门"/,
  )
  const angle = render('![城楼](<天安门图片/02 长安街.jpg>)')
  assert.match(
    angle,
    /<img src="\/sv\/api\/image\?path=%E5%A4%A9%E5%AE%89%E9%97%A8%E5%9B%BE%E7%89%87%2F02%20%E9%95%BF%E5%AE%89%E8%A1%97\.jpg"/,
  )
})

test('链接：工作区图片文件指向本地配图接口', () => {
  const html = render('[雪后天安门](天安门图片/05.jpg)')
  assert.match(
    html,
    /<a href="\/sv\/api\/image\?path=%E5%A4%A9%E5%AE%89%E9%97%A8%E5%9B%BE%E7%89%87%2F05\.jpg" target="_blank" rel="noopener noreferrer">雪后天安门<\/a>/,
  )
})
