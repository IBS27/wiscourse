import DOMPurify from "dompurify";
import { memo, useCallback, useEffect, useMemo, type MouseEvent } from "react";
import { useNavigate } from "@tanstack/react-router";
import { canvasUrl, fileHref, rewriteCanvasHref } from "@/lib/course-routes";
import { cn } from "@/lib/utils";
import { EXTERNAL_LINK, IMAGE_FRAME, INTERNAL_LINK, PROSE } from "@/lib/prose";

export interface Heading {
  id: string;
  level: 2 | 3;
  text: string;
}

export const CanvasHtml = memo(function CanvasHtml({
  html,
  courseId,
  onOutline,
  className,
}: {
  html: string | undefined;
  /** The course the HTML belongs to; resolves course-less Canvas links. */
  courseId: number;
  /** h2/h3 outline, in document order. Fires whenever the body changes. */
  onOutline?: (headings: Heading[]) => void;
  className?: string;
}) {
  const navigate = useNavigate();
  const { markup, headings } = useMemo(() => transform(html ?? "", courseId), [html, courseId]);

  useEffect(() => onOutline?.(headings), [headings, onOutline]);

  // One delegated handler instead of hydrating every anchor into a <Link>.
  const onClick = useCallback(
    (event: MouseEvent<HTMLDivElement>) => {
      if (event.defaultPrevented || event.button !== 0) return;
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      const target = event.target;
      if (!(target instanceof Element)) return;
      const anchor = target.closest("a[data-to]");
      const to = anchor?.getAttribute("data-to");
      if (!to) return;
      event.preventDefault();
      void navigate({ to });
    },
    [navigate],
  );

  if (markup === "") return null;
  return (
    <div
      className={cn(PROSE, IMAGE_FRAME, className)}
      onClick={onClick}
      // Sanitised above; `transform` only ever adds attributes of our own.
      dangerouslySetInnerHTML={{ __html: markup }}
    />
  );
});

// ── typography ──────────────────────────────────────────────────────────────

/** Files are objects, not prose — they get a chip. */
const FILE_CHIP =
  "inline-flex h-[26px] max-w-full items-center gap-[6px] rounded-md border border-line bg-surface px-[9px] align-[-7px] text-[12.5px] text-ink no-underline hover:bg-hover";
const EMBED_MARKER = "wiscourse-embed";
const EMBED_CARD =
  "my-3 inline-flex items-center gap-[7px] rounded-lg border border-line bg-sunken px-3 py-2 text-[12.5px] text-ink-2 no-underline hover:bg-hover";

const ICON = 'width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"';
const ARROW_SVG = `<svg ${ICON} class="ml-[3px] inline-block size-[11px] align-[-1px]" aria-hidden="true"><path d="M7 17 17 7"/><path d="M7 7h10v10"/></svg>`;
const FILE_SVG = `<svg ${ICON} class="size-[13px] shrink-0 text-ink-3" aria-hidden="true"><path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z"/><path d="M14 2v5h5"/></svg>`;

// ── sanitise + rewrite ──────────────────────────────────────────────────────

// Only what DOMPurify's default allow-list would otherwise let through:
// Canvas inline styles fight our tokens and its classes mean nothing here.
const SANITIZE = {
  FORBID_TAGS: ["style", "form", "input", "button"],
  FORBID_ATTR: ["style", "class", "srcset", "width", "height", "align", "bgcolor"],
  ALLOW_DATA_ATTR: false,
};

const MAX_TRANSFORM_CACHE = 64;
const transformCache = new Map<string, { markup: string; headings: Heading[] }>();
const NON_SPACE_RE = /[^\s\u00a0]/;
let arrowNodeTemplate: Element | null = null;
let fileNodeTemplate: Element | null = null;

function cloneArrowSvg(): Node {
  if (arrowNodeTemplate === null) {
    const tmp = document.createElement("span");
    tmp.innerHTML = ARROW_SVG;
    arrowNodeTemplate = tmp.firstElementChild!;
  }
  return arrowNodeTemplate.cloneNode(true);
}

function cloneFileSvg(): Node {
  if (fileNodeTemplate === null) {
    const tmp = document.createElement("span");
    tmp.innerHTML = FILE_SVG;
    fileNodeTemplate = tmp.firstElementChild!;
  }
  return fileNodeTemplate.cloneNode(true);
}

function transform(html: string, courseId: number): { markup: string; headings: Heading[] } {
  const trimmed = html.trim();
  if (trimmed === "") return { markup: "", headings: [] };
  const cacheKey = `${courseId}:${html}`;
  const cached = transformCache.get(cacheKey);
  if (cached !== undefined) {
    // Refresh LRU order
    transformCache.delete(cacheKey);
    transformCache.set(cacheKey, cached);
    return cached;
  }

  const headings: Heading[] = [];
  // Only run the pre-DOMPurify DOMParser pass when an iframe is actually present.
  let sourceHtml = html;
  if (/<iframe\b/i.test(html)) {
    const parsed = new DOMParser().parseFromString(html, "text/html");
    for (const frame of Array.from(parsed.querySelectorAll("iframe"))) {
      frame.replaceWith(embedLink(parsed, frame));
    }
    sourceHtml = parsed.body.innerHTML;
  }

  const fragment = DOMPurify.sanitize(sourceHtml, {
    ...SANITIZE,
    RETURN_DOM_FRAGMENT: true,
  });
  const root = document.createElement("div");
  root.appendChild(fragment);

  const used = new Set<string>();
  const tables: Element[] = [];
  for (const el of Array.from(root.querySelectorAll("a, p, h2, h3, table"))) {
    const tag = el.tagName;
    if (tag === "A") {
      rewriteAnchor(el as HTMLAnchorElement, courseId);
    } else if (tag === "P") {
      if (el.children.length === 0 && !NON_SPACE_RE.test(el.textContent ?? "")) el.remove();
    } else if (tag === "H2" || tag === "H3") {
      const level = tag === "H2" ? 2 : 3;
      const text = (el.textContent ?? "").replace(/\s+/g, " ").trim();
      if (text === "") continue;
      const id = uniqueId(el.getAttribute("id") ?? slug(text), used);
      el.setAttribute("id", id);
      headings.push({ id, level, text });
    } else if (tag === "TABLE") {
      tables.push(el);
    }
  }

  // Wide tables scroll on their own rather than stretching the column.
  for (let i = tables.length - 1; i >= 0; i--) {
    const table = tables[i];
    const wrap = document.createElement("div");
    wrap.setAttribute("data-table-wrap", "");
    table.replaceWith(wrap);
    wrap.appendChild(table);
  }

  const result = { markup: root.innerHTML, headings };
  if (transformCache.size >= MAX_TRANSFORM_CACHE) {
    const oldest = transformCache.keys().next().value;
    if (oldest !== undefined) transformCache.delete(oldest);
  }
  transformCache.set(cacheKey, result);
  return result;
}

/** Canvas embeds (Kaltura, Google Docs, YouTube) become a link, not a frame. */
function embedLink(doc: Document, frame: Element): Element {
  const src = frame.getAttribute("src") ?? "";
  const title = (frame.getAttribute("title") ?? "").trim();
  const anchor = doc.createElement("a");
  let href: string;
  try {
    href = new URL(src, canvasUrl("/")).href;
  } catch {
    href = canvasUrl("/");
  }
  anchor.setAttribute("href", href);
  // `rel` survives sanitisation, so it — not a data attribute — is what
  // tells the anchor pass that this used to be an embed.
  anchor.setAttribute("rel", EMBED_MARKER);
  anchor.textContent = title === "" ? "Open in Canvas" : `${title} — open in Canvas`;
  return anchor;
}

function rewriteAnchor(anchor: HTMLAnchorElement, courseId: number): void {
  const href = anchor.getAttribute("href") ?? "";

  if (anchor.getAttribute("rel") === EMBED_MARKER) {
    anchor.className = EMBED_CARD;
    openInNewTab(anchor);
    anchor.appendChild(cloneArrowSvg());
    return;
  }
  // In-page anchors (Canvas syllabi love them) stay in the page.
  if (href === "" || href.startsWith("#")) {
    anchor.className = INTERNAL_LINK;
    return;
  }

  const target = rewriteCanvasHref(href, courseId);
  if (target.kind === "internal") {
    anchor.setAttribute("href", target.to);
    anchor.setAttribute("data-to", target.to);
    anchor.className = INTERNAL_LINK;
    return;
  }
  if (target.kind === "file") {
    const to = fileHref(target.courseId, target.fileId);
    anchor.setAttribute("href", to);
    anchor.setAttribute("data-to", to);
    anchor.className = FILE_CHIP;
    const name = (anchor.textContent ?? "").trim();
    anchor.textContent = name === "" ? "File" : name;
    anchor.prepend(cloneFileSvg());
    return;
  }
  anchor.setAttribute("href", target.href);
  anchor.className = EXTERNAL_LINK;
  openInNewTab(anchor);
  anchor.appendChild(cloneArrowSvg());
}

function openInNewTab(anchor: HTMLAnchorElement): void {
  anchor.setAttribute("target", "_blank");
  anchor.setAttribute("rel", "noreferrer noopener");
}

function slug(text: string): string {
  const base = text
    .toLowerCase()
    .replace(/[^\w\s-]/g, "")
    .trim()
    .replace(/\s+/g, "-")
    .slice(0, 60);
  return base === "" ? "section" : base;
}

function uniqueId(candidate: string, used: Set<string>): string {
  let id = candidate;
  for (let n = 2; used.has(id); n += 1) id = `${candidate}-${n}`;
  used.add(id);
  return id;
}
