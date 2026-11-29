import { h, render } from "preact";
import { ConsoleOutput } from "../../src/components/ConsoleOutput.tsx";
import { tests, check, until, test } from "./harness.mjs";

export async function consoleRegressions() {
  await test("system metrics sections expand independently while keeping rates visible", async () => {
    for (const command of ["/system metrics", "/sudo /system metrics"]) {
      render(
        h(ConsoleOutput, {
          entry: {
            command,
            result:
              "# System metrics\n\n- History page hit rate: **84.86%**\n\n## History and unread caches\n\n| Metric | Value |\n| --- | ---: |\n| hits | 4752 |\n\n## Snapshot cache\n\n| Metric | Value |\n| --- | ---: |\n| hits | 10 |\n\n## Client metrics\n\n### First events\n\n| Milestone | Samples | Median bound | p95 bound |\n| --- | --- | --- | --- |\n| First chat display | 15 | ≤ 250 ms | ≤ 1 s |",
            error: false,
          },
        }),
        tests,
      );
      await until(() => tests.querySelectorAll("details").length === 3);
      const sections = [...tests.querySelectorAll("details")];
      check(
        sections.every((section) => !section.open),
        "Metrics sections start collapsed",
      );
      check(
        tests.querySelector("strong").getBoundingClientRect().height > 0,
        "Hit rate is visible",
      );
      const summary = sections[0].querySelector("summary");
      summary.click();
      check(
        sections[0].open && !sections[1].open,
        "Each section opens independently",
      );
      check(
        sections[0].querySelector("table").getBoundingClientRect().height > 0,
        "Expanded section displays its table",
      );
      summary.click();
      check(!sections[0].open, "Section closes again");
      summary.focus();
      check(
        document.activeElement === summary,
        "Native summary is keyboard focusable",
      );
      const client = sections[2];
      client.querySelector("summary").click();
      check(
        client.open &&
          client.querySelector("h3").textContent === "First events" &&
          client
            .querySelector("table")
            .textContent.includes("First chat display"),
        "Client metrics display readable headings and timings inside their section",
      );
      render(null, tests);
    }
  });

  await test("plain text system metrics copy the complete report", async () => {
    const clipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    const report = `System metrics\n\n${"counter: 42\n".repeat(500)}Final counter: 99\n`;
    const copied = [];
    let deny = false;
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        async writeText(text) {
          if (deny)
            throw new DOMException("Clipboard denied", "NotAllowedError");
          copied.push(text);
        },
      },
    });
    try {
      for (const command of [
        "/system metrics --txt",
        "/sudo /system metrics --txt",
      ]) {
        render(
          h(ConsoleOutput, {
            entry: {
              command,
              result: `\`\`\`text\n${report}\`\`\``,
              error: false,
            },
          }),
          tests,
        );
        await until(() => tests.querySelector(".metrics-code-actions button"));
        const button = tests.querySelector(".metrics-code-actions button");
        const block = tests.querySelector("pre");
        const status = tests.querySelector('[role="status"]');
        check(
          button.getBoundingClientRect().top >=
            block.getBoundingClientRect().bottom,
          "Copy button sits below the full code block",
        );
        deny = false;
        button.click();
        await until(() => status.textContent === "Copied");
        check(
          copied.pop() === report,
          "The full report is copied with its line breaks",
        );
        check(
          copied.length === 0,
          "Each activation writes to the clipboard once",
        );
        deny = true;
        button.click();
        await until(() => status.textContent === "Couldn’t copy");
        render(null, tests);
      }
    } finally {
      if (clipboard) Object.defineProperty(navigator, "clipboard", clipboard);
      else delete navigator.clipboard;
    }
  });
}
