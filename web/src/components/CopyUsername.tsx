import { useEffect, useState } from "preact/hooks";

export function CopyUsername({
  name,
  className,
}: {
  name: string;
  className: string;
}) {
  const [feedback, setFeedback] = useState("");
  useEffect(() => {
    if (!feedback) return;
    const timer = window.setTimeout(() => setFeedback(""), 1600);
    return () => window.clearTimeout(timer);
  }, [feedback]);
  return (
    <>
      <button
        type="button"
        class={className}
        aria-label={`Copy @${name}`}
        title="Copy username"
        onClick={() => {
          if (!navigator.clipboard?.writeText) {
            setFeedback("Copy unavailable");
            return;
          }
          navigator.clipboard.writeText(`@${name}`).then(
            () => setFeedback("Copied"),
            () => setFeedback("Couldn’t copy"),
          );
        }}
      >
        {feedback || `@${name}`}
      </button>
      <span class="visually-hidden" role="status">
        {feedback}
      </span>
    </>
  );
}
