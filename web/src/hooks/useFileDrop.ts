import type { RefObject } from "preact";
import { useLayoutEffect, useState } from "preact/hooks";

export function useFileDrop(
  input: RefObject<HTMLTextAreaElement>,
  allowed: boolean,
  attach: (file: File) => void,
) {
  const [hint, setHint] = useState("");
  useLayoutEffect(() => {
    function clear() {
      setHint("");
    }
    function drag(event: DragEvent) {
      const data = event.dataTransfer;
      if (!data?.types.includes("Files")) return;
      // Prevent the browser from opening files even outside the drop zone.
      event.preventDefault();
      const pane = input.current?.closest(".conversation");
      if (
        !allowed ||
        !(event.target instanceof Node) ||
        !pane?.contains(event.target)
      ) {
        data.dropEffect = "none";
        clear();
        return;
      }
      if (event.type === "drop") {
        clear();
        const file = data.files[0];
        if (file && data.files.length === 1) attach(file);
        return;
      }
      const multiple =
        Array.from(data.items).filter((item) => item.kind === "file").length >
        1;
      data.dropEffect = multiple ? "none" : "copy";
      setHint(multiple ? "Drop one file at a time" : "Drop to attach");
    }
    function leave(event: DragEvent) {
      const pane = input.current?.closest(".conversation");
      if (
        !(event.relatedTarget instanceof Node) ||
        !pane?.contains(event.relatedTarget)
      )
        clear();
    }
    window.addEventListener("dragenter", drag);
    window.addEventListener("dragover", drag);
    window.addEventListener("drop", drag);
    window.addEventListener("dragleave", leave);
    window.addEventListener("dragend", clear);
    window.addEventListener("blur", clear);
    return () => {
      window.removeEventListener("dragenter", drag);
      window.removeEventListener("dragover", drag);
      window.removeEventListener("drop", drag);
      window.removeEventListener("dragleave", leave);
      window.removeEventListener("dragend", clear);
      window.removeEventListener("blur", clear);
    };
  }, [input, allowed, attach]);
  return allowed && hint;
}
