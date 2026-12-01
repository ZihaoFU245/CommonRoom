export interface CleanupPreview {
  preview: string;
  cutoff: number | null;
  messages: number;
  attachments: number;
}
export function isCleanupPreview(value: unknown): value is CleanupPreview {
  if (!value || typeof value !== "object") return false;
  const data = value as Record<string, unknown>;
  return (
    typeof data["preview"] === "string" &&
    data["preview"].length > 0 &&
    (data["cutoff"] === null ||
      (typeof data["cutoff"] === "number" &&
        Number.isSafeInteger(data["cutoff"]) &&
        data["cutoff"] >= 0)) &&
    ["messages", "attachments"].every((key) => {
      const number = data[key];
      return (
        typeof number === "number" &&
        Number.isSafeInteger(number) &&
        number >= 0
      );
    })
  );
}
