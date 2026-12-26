/*
 * Checks for the answers in the chat window. Charts: every bar is there and has
 * its name, and the other axis has numbers. Text: lists, and what is shown while
 * a chart is built. Run with:
 *   pnpm exec tsx scripts/checks/charts.check.ts
 * Exits 1 when a check fails. Without a browser all texts have the size 0, so
 * this does not see texts that are cut or lie on top of each other.
 */
import assert from "node:assert/strict";
import { Children, cloneElement, createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ResponsiveContainer, XAxis } from "recharts";
import { RichText } from "../../src/components/financial/agent-dock";
import { ChartBlock, parseChartSpec, type ChartSpec } from "../../src/components/financial/chart-block";
import data from "../../src/lib/financial-data.json";

let failures = 0;
function check(name: string, run: () => void) {
  try {
    run();
    console.log(`  ✓ ${name}`);
  } catch (e) {
    failures++;
    console.error(`  ✗ ${name}\n${e instanceof Error ? e.message : e}`);
  }
}

/** About the size in the chat window. In a window of 390 pixels it is a bit narrower. */
const SIZE = { width: 290, height: 176 };
const NARROW = { ...SIZE, width: 249 };
type Chart = ReactElement<Partial<typeof SIZE> & { children?: ReactNode }>;

/** The chart inside the container, which draws nothing without a browser. */
function chartIn(node: ReactNode): Chart | undefined {
  for (const child of Children.toArray(node)) {
    if (!isValidElement<{ children?: ReactNode }>(child)) continue;
    const { children } = child.props;
    if (child.type === ResponsiveContainer) return children as Chart;
    const chart = chartIn(children);
    if (chart) return chart;
  }
}

function draw(spec: ChartSpec, size = SIZE) {
  const chart = chartIn(ChartBlock({ spec }));
  assert.ok(chart, "no chart");
  const svg = renderToStaticMarkup(cloneElement(chart, size));
  const axis = Children.toArray(chart.props.children).find((child) => isValidElement(child) && child.type === XAxis);
  return {
    interval: (axis as ReactElement<{ interval?: unknown }> | undefined)?.props.interval,
    /** Where the turned names end, from left to right. */
    turned: [...svg.matchAll(/ transform="rotate\(-30, ([\d.]+),/g)].map(([, x]) => Number(x)),
    texts: [...svg.matchAll(/<tspan[^>]*>([^<]*)<\/tspan>/g)].map(([, text]) => text),
    bars: [...svg.matchAll(/<path [^>]*class="recharts-rectangle"[^>]*>/g)].map(([path]) => {
      const [x, y, width, height] = ["x", "y", "width", "height"].map((name) =>
        Number(path.match(` ${name}="([^"]*)"`)?.[1]),
      );
      return { x, y, width, height };
    }),
  };
}

const LABELS = ["Skilled Nursing", "Assisted Living", "Home Health", "Hospice", "Rehabilitation"];
const VALUES = [7.5, 12.3, 9.3, 12.4, 10.2];

for (const type of ["bar", "horizontalBar"] as const) {
  const { texts, bars } = draw({ type, labels: LABELS, datasets: [{ label: "Margin %", data: VALUES }] });

  check(`${type}: every bar has its name, and the other axis has numbers`, () => {
    assert.deepEqual(texts.filter((text) => LABELS.includes(text)), LABELS);
    const numbers = texts.filter((text) => !LABELS.includes(text)).map(Number);
    assert.ok(numbers.length >= 3 && Math.max(...numbers) >= 12.4, `the numbers are ${numbers}`);
  });

  check(`${type}: all bars are inside the chart, next to each other and as long as their values`, () => {
    assert.equal(bars.length, VALUES.length, "bars");
    const [place, length] = type === "bar" ? (["x", "height"] as const) : (["y", "width"] as const);
    bars.forEach((bar, i) => {
      const { x, y, width, height } = bar;
      const isInside = x >= 0 && y >= 0 && x + width <= SIZE.width && y + height <= SIZE.height;
      assert.ok(isInside, `bar ${i} is outside: ${JSON.stringify(bar)}`);
      if (i > 0) assert.ok(bar[place] - bars[i - 1][place] > 14, `bar ${i} is on the one before it`);
      const expected = (bars[0][length] * VALUES[i]) / VALUES[0];
      assert.ok(Math.abs(bar[length] - expected) < 0.1, `bar ${i} is ${bar[length]} long and not ${expected}`);
    });
  });
}

/* ── names of locations ────────────────────────────────────────────── */

const LOCATIONS = [...new Set(Object.values(data.facilities).map(({ name }) => name))];
const locationsOf = (line: string) => LOCATIONS.filter((name) => name.startsWith(`PruittHealth ${line} —`)).slice(0, 5);
const GROUPS: [name: string, locations: string[]][] = [
  ["five Hospice locations", locationsOf("Hospice")],
  ["five Home Health locations", locationsOf("Home Health")],
  ["eight mixed locations", LOCATIONS.filter((_, i) => i % 20 === 0)],
];

for (const type of ["bar", "horizontalBar"] as const) {
  const shownNames = (labels: string[]) =>
    draw({ type, labels, datasets: [{ label: "Value", data: labels.map((_, i) => i + 1) }] }).texts.filter((text) =>
      Number.isNaN(Number(text)),
    );

  for (const [group, locations] of GROUPS) {
    check(`${type}: ${group} have different names, without the company in front`, () => {
      const shown = shownNames(locations);
      assert.equal(new Set(shown).size, group.startsWith("five") ? 5 : 8, `the names are ${shown.join(" | ")}`);
      shown.forEach((name, i) => {
        // Only names under bars are cut.
        const end = type === "bar" ? name.replace(/…$/, "") : `${name} [Illustrative]`;
        assert.ok(!name.includes("PruittHealth") && locations[i].includes(` ${end}`), `${locations[i]} is ${name}`);
      });
    });
  }

  check(`${type}: a name that is not a location keeps the company`, () => {
    const cut = type === "bar" ? "PruittHealth aver…" : "PruittHealth average";
    assert.deepEqual(shownNames(["PruittHealth", "PruittHealth average"]), ["PruittHealth", cut]);
  });

  check(`${type}: labels can be numbers, for example years`, () => {
    const spec = parseChartSpec(`{"type":"${type}","labels":[2024,2025],"datasets":[{"data":[1,2]}]}`);
    const { texts } = draw(spec!);
    assert.ok(texts.includes("2024") && texts.includes("2025"), `the texts are ${texts}`);
  });
}

/* ── names under a line ────────────────────────────────────────────── */

const MONTHS = ["2025-12", "2026-01", "2026-02", "2026-03", "2026-04", "2026-05"];
const line = (labels: string[], size = SIZE) =>
  draw({ type: "line", labels, datasets: [{ label: "Citations", data: labels.map((_, i) => i + 1) }] }, size);

check("line: each of six months has its name, turned like the names under bars and with enough room", () => {
  for (const size of [SIZE, NARROW]) {
    const { texts, turned, interval } = line(MONTHS, size);
    assert.deepEqual(texts.filter((text) => text.includes("-")), MONTHS);
    assert.equal(turned.length, 6, "turned names");
    // Any other value lets recharts leave out names in a browser, which it does not do here.
    assert.equal(interval, 0);
    // A line of 10 pixels that is turned by 30 degrees is 20 pixels wide.
    turned.forEach((x, i) => assert.ok(i === 0 || x - turned[i - 1] >= 22, `name ${i} at ${x} with ${size.width}`));
  }
});

check("line: with 24 months every third name is shown, so that they do not cover each other", () => {
  const months = Array.from({ length: 24 }, (_, i) => `2025-${i + 1}`);
  const { texts, turned } = line(months, NARROW);
  assert.deepEqual(texts.filter((text) => text.includes("-")), months.filter((_, i) => i % 3 === 0));
  turned.forEach((x, i) => assert.ok(i === 0 || x - turned[i - 1] >= 22, `name ${i} at ${x}`));
});

/* ── text ──────────────────────────────────────────────────────────── */

const rich = (text: string) => renderToStaticMarkup(createElement(RichText, { text }));

check("the text while a chart is built is in italics and shows no marks", () => {
  assert.equal(rich('```chart\n{"type":"bar","la'), "<p><em>▤ building chart…</em></p>");
});

check("bullets have no empty line behind them, a paragraph after the list has one before it", () => {
  const bullet = (text: string) => `<span class='block pl-3'>• ${text}</span>`;
  assert.equal(
    rich("Two points:\n- One\n- Two\n\nA paragraph."),
    `<p>Two points:<br/>${bullet("One")}${bullet("Two")}<br/>A paragraph.</p>`,
  );
});

/** Lines as in the answers of the model on 2026-12-26. */
const ANSWER = `### DRAFT corrective actions
1. **Monitoring**
   - Continue **daily audits**.
     - F0880, grade L
     “Text that belongs to the bullet.”
   **Owner:** Infection Preventionist

2. **Macon**
   > “Resident #R187 was admitted.”

> The facility will complete - by 2027 - the training.`;

check("headings, quotes and nested bullets show no marks, and each level is further to the right", () => {
  const block = (space: string, text: string) => `<span class='block ${space}'>${text}</span>`;
  const bold = (text: string) => `<strong class='text-ph-primary'>${text}</strong>`;
  const quote = (text: string) => block("border-l-2 border-ph-gray-200 pl-2", text);
  assert.equal(
    rich(ANSWER),
    [
      "<p>",
      block("font-semibold text-ph-ink", "DRAFT corrective actions"),
      `1. ${bold("Monitoring")}<br/>`,
      block("pl-6", `• Continue ${bold("daily audits")}.`),
      block("pl-9", "• F0880, grade L"),
      block("pl-6", "“Text that belongs to the bullet.”"),
      block("pl-3", `${bold("Owner:")} Infection Preventionist`),
      `<br/>2. ${bold("Macon")}<br/>`,
      block("pl-3", quote("“Resident #R187 was admitted.”")),
      "<br/>",
      block("", quote("The facility will complete - by 2027 - the training.")),
      "</p>",
    ].join(""),
  );
});

check("signs that are no marks stay as they are", () => {
  assert.equal(rich("#1 is Georgia\n>90 days\n-5%\r\nEnd"), "<p>#1 is Georgia<br/>&gt;90 days<br/>-5%\r<br/>End</p>");
});

check("no HTML of an answer gets into the page", () => {
  const evil = `<img src=x onerror="alert(1)">`;
  const places = ["", "- ", "   - ", "> ", "   > - ", "## ", "     "].map((start) => `${start}${evil}`);
  const html = rich([...places, `**${evil}**`, ` *${evil}*`, `\`${evil}\``].join("\n"));
  assert.equal(html.split("&lt;img src=x").length - 1, places.length + 3, html);
  assert.equal(html.replace(/<\/?(p|span|strong|em|code)( class='[\w\s[\].-]*')?>|<br\/>/g, "").match(/[<>]/), null, html);
});

console.log(failures === 0 ? "\nAll checks passed." : `\n${failures} check(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
