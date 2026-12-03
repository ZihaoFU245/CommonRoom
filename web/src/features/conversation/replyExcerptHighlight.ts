import type { SelectionExcerpt } from "./selectionReply.ts";

const highlightName = "selection-reply-jump";

function excerptRange(content: HTMLElement, excerpt: SelectionExcerpt) {
  const walker = document.createTreeWalker(content, NodeFilter.SHOW_TEXT);
  const nodes: Text[] = [];
  const offsets: number[] = [];
  let searchable = "";
  let offset = 0;
  // Joining DOM text without whitespace also matches selections across rendered
  // line and paragraph breaks, which Selection.toString includes.
  for (
    let node = walker.nextNode();
    node instanceof Text;
    node = walker.nextNode()
  ) {
    nodes.push(node);
    for (let index = 0; index < node.length; index++) {
      const character = node.data.charAt(index);
      if (/\s/u.test(character)) continue;
      searchable += character;
      offsets.push(offset + index);
    }
    offset += node.length;
  }

  const search = excerpt.text.replace(/\s/gu, "");
  if (!search) return;
  let match = searchable.indexOf(search);
  if (match < 0) return;
  const preferred = excerpt.offset ?? 0;
  const distance = (index: number) =>
    Math.abs((offsets[index] ?? 0) - preferred);
  for (
    let next = searchable.indexOf(search, match + 1);
    next >= 0 && distance(next) < distance(match);
    next = searchable.indexOf(search, next + 1)
  ) {
    match = next;
  }
  const start = offsets[match] ?? 0;
  const end = (offsets[match + search.length - 1] ?? start) + 1;
  const range = document.createRange();
  let position = 0;
  for (const node of nodes) {
    const next = position + node.length;
    if (start >= position && start < next)
      range.setStart(node, start - position);
    if (end > position && end <= next) {
      range.setEnd(node, end - position);
      return range;
    }
    position = next;
  }
  return undefined;
}

export function prepareReplyExcerpt(
  id: string,
  excerpt: SelectionExcerpt,
  expand: () => void,
) {
  let content: HTMLElement | null = null;
  let range: Range | undefined;
  let dirty = false;
  let expanded = false;
  let visible = false;
  let disposed = false;
  let timer = 0;
  const registry = globalThis.CSS?.highlights;
  const deadline = performance.now() + 900;
  const observer = new MutationObserver(() => {
    dirty = true;
  });

  function dispose() {
    if (disposed) return;
    disposed = true;
    observer.disconnect();
    window.clearTimeout(timer);
    registry?.delete(highlightName);
  }

  return {
    destination(
      this: void,
      history: HTMLElement,
    ): number | "pending" | undefined {
      if (disposed) return undefined;
      const row = document.getElementById(id);
      const next = history.contains(row)
        ? (row?.querySelector<HTMLElement>(".message-preview-content") ?? null)
        : null;
      if (next !== content) {
        observer.disconnect();
        if (next)
          observer.observe(next, {
            subtree: true,
            childList: true,
            characterData: true,
          });
        content = next;
        dirty = true;
      }
      if (dirty) {
        range = content ? excerptRange(content, excerpt) : undefined;
        dirty = false;
      }
      visible = false;
      const rect = range?.getBoundingClientRect();
      if (rect?.height) {
        const folded = content?.closest(".message-preview.folded");
        if (
          folded &&
          rect.bottom > folded.getBoundingClientRect().bottom - 12
        ) {
          if (!expanded) {
            expanded = true;
            expand();
          }
        } else {
          visible = true;
          const viewport = history.getBoundingClientRect();
          return (
            history.scrollTop +
            (rect.top + rect.bottom - viewport.top - viewport.bottom) / 2
          );
        }
      }
      return performance.now() < deadline ? "pending" : undefined;
    },
    highlight() {
      observer.disconnect();
      if (
        disposed ||
        !visible ||
        !content?.isConnected ||
        !range ||
        range.collapsed ||
        !registry ||
        typeof Highlight !== "function"
      )
        return false;
      registry.delete(highlightName);
      registry.set(highlightName, new Highlight(range));
      timer = window.setTimeout(dispose, 2200);
      return true;
    },
    dispose,
  };
}
