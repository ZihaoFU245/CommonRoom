import { readStorage } from "../../api/browserStorage.ts";
const htmlKey = "commonroom-markdown-html";
export const loadMarkdownHtml = () => readStorage(htmlKey) === "on";
