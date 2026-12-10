import { memo, useMemo, type MouseEvent } from "react";
import { useNavigate } from "@tanstack/react-router";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { EXTERNAL_LINK, INTERNAL_LINK, PROSE } from "@/lib/prose";
import { cn } from "@/lib/utils";

function Anchor({ href, children }: { href?: string; children?: React.ReactNode }) {
  const navigate = useNavigate();
  const to = href ?? "";
  // Tool results hand the model wiscourse paths; those stay in the app.
  if (to.startsWith("/") && !to.startsWith("//")) {
    const onClick = (event: MouseEvent<HTMLAnchorElement>) => {
      if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      void navigate({ to });
    };
    return (
      <a href={to} onClick={onClick} className={INTERNAL_LINK}>
        {children}
      </a>
    );
  }
  if (/^https:\/\//i.test(to)) {
    return (
      <a href={to} target="_blank" rel="noreferrer noopener" className={EXTERNAL_LINK}>
        {children}
      </a>
    );
  }
  return <>{children}</>;
}

const components: Components = {
  a: ({ href, children }) => <Anchor href={href}>{children}</Anchor>,
  table: ({ children }) => (
    <div data-table-wrap>
      <table>{children}</table>
    </div>
  ),
  // The model shouldn't send images; if it does, show nothing it could fetch.
  img: () => null,
};

const REMARK_PLUGINS = [remarkGfm];

/**
 * Splits markdown into independent top-level blocks on blank lines while
 * keeping fenced code blocks (` ``` ` / `~~~`) and reference link definitions
 * intact. During streaming, completed blocks stay referentially identical so
 * `MarkdownBlock` skips re-parsing everything except the active trailing block.
 */
function splitMarkdownBlocks(text: string): string[] {
  // Reference-style link definitions `[id]: url` can span blocks; parse whole doc if present.
  if (/^\[[^\]]+\]:\s+\S/m.test(text)) return [text];
  const lines = text.split("\n");
  const blocks: string[] = [];
  let buf: string[] = [];
  let fence: string | null = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trimStart();
    if (fence === null) {
      if (trimmed.startsWith("```") || trimmed.startsWith("~~~")) {
        fence = trimmed.slice(0, 3);
        buf.push(line);
      } else if (trimmed === "") {
        if (buf.length > 0) {
          blocks.push(buf.join("\n"));
          buf = [];
        }
      } else {
        buf.push(line);
      }
    } else {
      buf.push(line);
      if (trimmed.startsWith(fence) && trimmed.slice(fence.length).trim() === "") {
        fence = null;
      }
    }
  }
  if (buf.length > 0) blocks.push(buf.join("\n"));
  return blocks;
}

const MarkdownBlock = memo(function MarkdownBlock({ block }: { block: string }) {
  return (
    <ReactMarkdown remarkPlugins={REMARK_PLUGINS} components={components} skipHtml>
      {block}
    </ReactMarkdown>
  );
});

/** Assistant prose. Raw HTML in the text is never rendered. */
export const Markdown = memo(function Markdown({ text, className }: { text: string; className?: string }) {
  const blocks = useMemo(() => splitMarkdownBlocks(text), [text]);
  return (
    <div className={cn(PROSE, "text-[14px] leading-[1.65] [&_p]:mb-3 [&_ul]:mb-3 [&_ol]:mb-3 [&_li]:my-1", className)}>
      {blocks.map((block, index) => (
        <MarkdownBlock key={index} block={block} />
      ))}
    </div>
  );
});
