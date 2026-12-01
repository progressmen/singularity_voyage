/**
 * 网页配图检索：先用现有搜索拿到相关网页，再从页面提取封面图/正文图。
 *
 * 不引入额外的图片搜索服务：复用 `ctx.web.search` 与 `ctx.web.fetch`，
 * 因此不需要新密钥。图片地址只做「结构上可用」的校验（http(s)、常见格式、
 * 排除小图标与统计像素），是否真的能加载由浏览器决定，前端会隐藏破图。
 */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-web'

/** 一条配图候选。 */
export interface ImageHit {
  /** 可直接写进 Markdown 的图片地址。 */
  url: string
  /** 图片所在网页。 */
  pageUrl: string
  /** 网页标题。 */
  title: string
}

/** 单页抓取超时：搜索结果再多也不拖住整轮回答。 */
const PAGE_TIMEOUT_MS = 6000

/**
 * 明显不是正文配图的地址片段（图标、头像、统计像素、站点装饰等）。
 * 中文站点常把按钮/备案/版权图放在正文附近，地址里会带中文，匹配前会先解码。
 */
const BLOCKED_URL_PARTS = [
  'sprite',
  'logo',
  'icon',
  'avatar',
  'emoji',
  'badge',
  'pixel',
  'tracking',
  'analytics',
  'placeholder',
  'blank.gif',
  '1x1',
  'spacer',
  'sharepic',
  'qrcode',
  'qr_code',
  // 站点导航、分享、备案、版权与懒加载占位图
  'banner',
  'btn',
  'button',
  'share',
  'weixin',
  'wechat',
  '公众号',
  '二维码',
  'beian',
  '备案',
  'gongan',
  '公安',
  'copyright',
  '版权',
  'loading',
  'lazyload',
  'lazy-load',
  // 站点静态资源与常见装饰文件名（arrow2.png、copy_py2.png、unsubscribe-blue.png、QQ2019... 等）
  'static/',
  'arrow',
  'copy_',
  'copy-',
  'unsubscribe',
  'qq',
]

/** 常见位图格式；只接受能在浏览器里直接展示的类型。 */
const IMAGE_EXT_RE = /\.(png|jpe?g|webp|gif|avif)(?:[?#]|$)/i

/** 照片常用格式；同尺寸时优先于 png/gif 等站点素材。 */
const PHOTO_EXT_RE = /\.(jpe?g|webp)(?:[?#]|$)/i

/** 解析标签属性，返回小写键名到值的映射。 */
function parseAttrs(tag: string): Record<string, string> {
  const attrs: Record<string, string> = {}
  for (const match of tag.matchAll(/([\w:-]+)\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/g)) {
    const key = match[1]
    const raw = match[2]
    if (key === undefined || raw === undefined) continue
    attrs[key.toLowerCase()] = raw.replace(/^["']|["']$/g, '')
  }
  return attrs
}

/** 把相对地址补全为绝对地址；非法地址返回 undefined。 */
export function resolveImageUrl(raw: string, pageUrl: string): string | undefined {
  const value = raw.trim().replace(/&amp;/g, '&')
  if (value.length === 0 || value.startsWith('data:')) return undefined
  try {
    const url = new URL(value, pageUrl)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined
    return url.toString()
  } catch {
    return undefined
  }
}

/** 小写并解码 URL，便于命中中文与百分号编码的站点装饰片段。 */
function normalizeForMatch(url: string): string {
  const lower = url.toLowerCase()
  try {
    return decodeURIComponent(lower)
  } catch {
    return lower
  }
}

/** 是否为可用的正文配图地址。 */
export function isUsableImageUrl(url: string): boolean {
  const lower = normalizeForMatch(url)
  if (lower.includes('/favicon') || lower.includes('favicon.')) return false
  if (!IMAGE_EXT_RE.test(lower) && !/[?&](?:image|img|pic|url)=/i.test(lower)) return false
  return !BLOCKED_URL_PARTS.some(part => lower.includes(part))
}

/** 正文候选图及其尺寸信息，用于打分排序。 */
interface ContentImage {
  url: string
  /** 尺寸估算：宽高都已知时取面积，只知宽度时按正方形估算。 */
  size: number
  /** 是否为 jpg/webp 等照片格式。 */
  photo: boolean
  /** 页面中的先后顺序，用于同分时保持自然顺序。 */
  order: number
}

/** 从 srcset 中挑选最大的候选图；优先 width 描述符，其次像素密度。 */
function pickLargestSrcset(srcset: string | undefined): { url: string; width?: number } | undefined {
  if (srcset === undefined) return undefined
  let best: { url: string; rank: number; width?: number } | undefined
  for (const entry of srcset.split(',')) {
    const [url, descriptor] = entry.trim().split(/\s+/)
    if (url === undefined || url.length === 0) continue
    const widthMatch = descriptor?.match(/^(\d+)w$/i)
    const densityMatch = descriptor?.match(/^(\d+(?:\.\d+)?)x$/i)
    const width = widthMatch?.[1] === undefined ? undefined : Number(widthMatch[1])
    const rank = width ?? (densityMatch?.[1] === undefined ? 0 : Number(densityMatch[1]) * 1000)
    if (best === undefined || rank > best.rank) {
      best = { url, rank, ...(width === undefined ? {} : { width }) }
    }
  }
  return best
}

/**
 * 从 HTML 提取候选图片：og:image / twitter:image 优先，正文图片按尺寸与格式排序。
 * @param html - 网页 HTML。
 * @param pageUrl - 重定向后的最终地址，用于补全相对路径。
 * @returns 去重后的绝对图片地址（最多 4 个）。
 */
export function extractPageImages(html: string, pageUrl: string): string[] {
  const metaImages: string[] = []
  const contentImages: ContentImage[] = []
  const seen = new Set<string>()
  const add = (raw: string | undefined): string | undefined => {
    if (raw === undefined) return undefined
    const url = resolveImageUrl(raw, pageUrl)
    if (url === undefined || seen.has(url) || !isUsableImageUrl(url)) return undefined
    seen.add(url)
    return url
  }

  // 1) 社交卡片封面图：通常就是页面的主图
  for (const tag of html.match(/<meta\b[^>]*>/gi) ?? []) {
    const attrs = parseAttrs(tag)
    const key = (attrs.property ?? attrs.name ?? '').toLowerCase()
    if (key === 'og:image' || key === 'og:image:url' || key === 'og:image:secure_url'
      || key === 'twitter:image' || key === 'twitter:image:src') {
      const url = add(attrs.content)
      if (url !== undefined) metaImages.push(url)
    }
    if (metaImages.length >= 4) break
  }

  // 2) <link rel="image_src">
  for (const tag of html.match(/<link\b[^>]*>/gi) ?? []) {
    const attrs = parseAttrs(tag)
    if ((attrs.rel ?? '').toLowerCase() === 'image_src') {
      const url = add(attrs.href)
      if (url !== undefined) metaImages.push(url)
    }
    if (metaImages.length >= 4) break
  }

  // 3) 正文图片：过滤小图与站点装饰，收集后按尺寸降序、照片格式优先
  for (const tag of html.match(/<img\b[^>]*>/gi) ?? []) {
    const attrs = parseAttrs(tag)
    const srcset = pickLargestSrcset(attrs.srcset ?? attrs['data-srcset'])
    const width = Number(attrs.width ?? 0) || srcset?.width || 0
    const height = Number(attrs.height ?? 0)
    if (width > 0 && width < 120) continue
    if (height > 0 && height < 90) continue
    let url: string | undefined
    // src 可能是懒加载占位图；依次尝试常见懒加载属性与 srcset 最大图
    for (const raw of [attrs.src, attrs['data-src'], attrs['data-original'], srcset?.url]) {
      if (raw === undefined || raw.trim().startsWith('data:')) continue
      url = add(raw)
      if (url !== undefined) break
    }
    if (url === undefined) continue
    contentImages.push({
      url,
      size: width > 0 ? width * (height > 0 ? height : width) : 0,
      photo: PHOTO_EXT_RE.test(url),
      order: contentImages.length,
    })
  }

  contentImages.sort((a, b) =>
    b.size - a.size || Number(b.photo) - Number(a.photo) || a.order - b.order)

  return [...metaImages, ...contentImages.map(item => item.url)].slice(0, 4)
}

/** 抓取单个网页并提取图片；失败按无图处理。 */
async function fetchPageImages(ctx: Context, pageUrl: string, signal?: AbortSignal): Promise<string[]> {
  const timeout = AbortSignal.timeout(PAGE_TIMEOUT_MS)
  const pageSignal = signal === undefined ? timeout : AbortSignal.any([signal, timeout])
  const result = await ctx.web.fetch({ url: pageUrl }, pageSignal)
  if (result.statusCode < 200 || result.statusCode >= 300) return []
  if (result.body.kind !== 'html') return []
  return extractPageImages(result.body.content, result.url)
}

/**
 * 搜索主题相关网页并提取可用配图。
 * @param ctx - 插件上下文（使用 `ctx.web.search` / `ctx.web.fetch`）。
 * @param query - 图片主题。
 * @param options - 抓取网页数与返回图片数上限。
 */
export async function searchImages(
  ctx: Context,
  query: string,
  options: { count?: number; pages?: number; signal?: AbortSignal } = {},
): Promise<ImageHit[]> {
  const count = Math.min(8, Math.max(1, Math.trunc(options.count ?? 4)))
  const pages = Math.min(4, Math.max(1, Math.trunc(options.pages ?? 3)))
  const result = await ctx.web.search({ query, maxResults: pages }, options.signal)
  const sources = result.sources.slice(0, pages)
  if (sources.length === 0) return []

  const settled = await Promise.allSettled(
    sources.map(source => fetchPageImages(ctx, source.url, options.signal)),
  )
  const hits: ImageHit[] = []
  const seen = new Set<string>()
  for (let index = 0; index < sources.length; index += 1) {
    if (hits.length >= count) break
    const outcome = settled[index]
    const source = sources[index]
    if (outcome === undefined || source === undefined) continue
    if (outcome.status !== 'fulfilled') continue
    for (const url of outcome.value) {
      if (seen.has(url)) continue
      seen.add(url)
      hits.push({
        url,
        pageUrl: source.url,
        title: source.title ?? '',
      })
      if (hits.length >= count) break
    }
  }
  return hits
}
